-- Rows the app wrote meet the bank's (docs/bank-sync.md §4 "Rows the app wrote meet the bank's",
-- §12 "Matching (2026-10-26)"; data-model.md §4, §5). Written after a card pre-authorisation came
-- as two pending rows (the hold, then the final charge under the same entry_reference) and the
-- look that showed a row typed by hand never meeting its bank row in an account that sends card
-- payments pending first.
-- * A pending row keeps its entry_reference as source_ref.pending_ref; a later fetch listing the
--   reference with a new amount updates that row, and a booked row takes its pending row by it.
-- * An app-made row (typed or scheduled, not yet met by the bank) is claimed by a pending row of
--   the same amount within 7 days, and by step 3 within 7 days (YNAB and CSV rows keep ±1 day);
--   a claim records source_ref.matched, which unmatch_transaction() ("Not the same payment")
--   restores. A close amount with the same payee asks instead: needs_review = 'possible_match',
--   answered by resolve_possible_match().
-- * The booking of a pending row the bank made meets an app-made row of the booked amount (typed
--   after the pending row arrived, or for a hold's final charge). In one batch the app-made row a
--   booked row would meet is reserved for it. A reconciled row keeps its amount and is flagged,
--   and is never asked about.
-- * dismiss_pending() takes any pending row; on one that was app-made it gives the person's row
--   back and removes only the bank's part, as a CSV "reverted" line now does. The stale checks
--   count such a row as the feed's. "Separate payment" keeps the bank row's keys apart.
-- * A transfer side the bank's payment joined counts as confirmed (confirmed_by_import).
-- * v_review appends pending and match.
-- * Data: pending_ref onto the live pending bank rows; a pending bank row whose reference a booked
--   row or a newer pending row of another batch carries is soft-deleted as superseded.

-- 1. Helpers ------------------------------------------------------------------------------------------

create index transactions_pending_ref on public.transactions (account_id, (source_ref ->> 'pending_ref'))
  where deleted_at is null and bank_status = 'pending';

-- An app-made row the bank has not met: typed or scheduled, no bank status, key or CSV id, kind
-- normal, not kept apart from the incoming row's keys.
create function private.is_app_made(t public.transactions, p_keys text[]) returns boolean
language sql immutable set search_path = '' as $$
  select t.deleted_at is null and t.kind = 'normal' and t.import_source in ('manual', 'scheduled')
     and t.bank_reference is null and t.pending_key is null and t.bank_status is null
     and coalesce(t.source_id, '') not like 'csv:%' and t.source_ref ->> 'csv_id' is null
     and not coalesce(t.source_ref -> 'kept_apart' ?| coalesce(p_keys, '{}'), false)
$$;

-- The app-made row of exactly this amount that a bank or CSV row of p_day (and p_day2, its
-- transaction date) meets: within 7 days of either, the same normalised payee first, then the
-- closest date, a plain row before a split, the oldest. Locked.
create function private.app_made_twin(p_account uuid, p_amount bigint, p_day date, p_day2 date, p_payee_norm text,
                                      p_keys text[], p_claimed uuid[], p_batch uuid) returns uuid
language plpgsql set search_path = '' as $$
declare
  v_id uuid;
begin
  select x.id into v_id
  from public.transactions x
  left join public.payees p on p.id = x.payee_id
  where x.account_id = p_account and x.amount = p_amount and private.is_app_made(x, p_keys)
    and (x.date between p_day - 7 and p_day + 7 or (p_day2 is not null and x.date between p_day2 - 7 and p_day2 + 7))
    and x.id <> all(coalesce(p_claimed, '{}')) and x.import_batch_id is distinct from p_batch
  order by (lower(coalesce(public.normalise_payee(x.bank_payee_raw), p.name, '')) = lower(coalesce(p_payee_norm, ''))
            and coalesce(p_payee_norm, '') <> '') desc,
           least(abs(x.date - p_day), abs(x.date - coalesce(p_day2, p_day))), x.is_split, x.created_at, x.id
  limit 1
  for update of x;
  return v_id;
end $$;

-- The app-made plain row a new bank or CSV row may be (the "Same payment" question): same account
-- and direction, not reconciled, another amount at most €2 or 10% of the bank's away, within 7
-- days, the same payee (the one the new row resolved to, or the same name); the closest amount,
-- then date, the oldest.
create function private.near_app_made(p_account uuid, p_amount bigint, p_day date, p_day2 date, p_payee uuid,
                                      p_payee_norm text, p_keys text[], p_claimed uuid[], p_batch uuid) returns uuid
language sql stable set search_path = '' as $$
  select x.id
  from public.transactions x
  left join public.payees p on p.id = x.payee_id
  where x.account_id = p_account and private.is_app_made(x, p_keys) and x.transfer_id is null and not x.is_split
    and x.cleared <> 'reconciled'
    and sign(x.amount) = sign(p_amount) and x.amount <> p_amount
    and abs(x.amount - p_amount) <= greatest(200, abs(p_amount) / 10)
    and (x.date between p_day - 7 and p_day + 7 or (p_day2 is not null and x.date between p_day2 - 7 and p_day2 + 7))
    and (x.payee_id = p_payee or (coalesce(p_payee_norm, '') <> '' and lower(p.name) = lower(p_payee_norm)))
    and x.id <> all(coalesce(p_claimed, '{}')) and x.import_batch_id is distinct from p_batch
  order by abs(x.amount - p_amount), least(abs(x.date - p_day), abs(x.date - coalesce(p_day2, p_day))), x.created_at, x.id
  limit 1
$$;

-- source_ref.matched for a claim of t: the row as the person had it, the bank's amount, the feed,
-- the batch, how it was met. A row met before keeps its first record with the new bank amount.
create function private.matched_record(t public.transactions, p_bank_amount bigint, p_source text, p_batch uuid,
                                       p_how text) returns jsonb
language sql stable set search_path = '' as $$
  select case
    when t.source_ref ? 'matched' then jsonb_set(t.source_ref -> 'matched', '{bank_amount}', to_jsonb(p_bank_amount))
    else jsonb_build_object('amount', t.amount, 'amount_budget', t.amount_budget, 'overridden', t.amount_budget_overridden,
                            'date', t.date, 'cleared', t.cleared, 'source_id', t.source_id, 'bank_amount', p_bank_amount,
                            'source', p_source, 'batch', p_batch, 'how', p_how, 'at', pg_catalog.now())
  end
$$;

-- The bank's part of a row, the keys and extras an import wrote into source_ref.
create function private.bank_extras(p_ref jsonb) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_strip_nulls(jsonb_build_object('raw', p_ref -> 'raw', 'pending_ref', p_ref -> 'pending_ref',
                                              'pending_key', p_ref -> 'pending_key', 'csv_id', p_ref -> 'csv_id',
                                              'mcc', p_ref -> 'mcc'))
$$;

-- The keys a bank or CSV row carries, as source_ref.kept_apart records them: its reference,
-- pending key, CSV id and the bank's own reference ('ref:' and the entry_reference).
create function private.bank_keys(t public.transactions) returns jsonb
language sql immutable set search_path = '' as $$
  select to_jsonb(array_remove(array[t.bank_reference, t.pending_key, t.source_id, t.source_ref ->> 'csv_id',
                                     'ref:' || coalesce(t.source_ref ->> 'pending_ref',
                                                        nullif(btrim(t.source_ref #>> '{raw,entry_reference}'), ''))],
                               null))
$$;

-- An app-made row takes a bank or CSV row's place ("Same payment", a pending amount's re-check, a
-- booking's check): the bank's amount (a split, a transfer side or a reconciled row keeps its own
-- and is flagged), date (not for a transfer side, a split or a reconciled row), status, keys and
-- bank fields; its payee, category, memo and approval stay, and a category the bank row had fills
-- an uncategorised plain row. The bank row gives its keys up and is soft-deleted with
-- source_ref.joined_into.
create function private.join_bank_row(p_bank uuid, p_mine uuid, p_how text) returns void
language plpgsql set search_path = '' as $$
declare
  b public.transactions;
  m public.transactions;
  v_plain boolean;
  v_keep boolean;
begin
  select * into b from public.transactions where id = p_bank for update;
  select * into m from public.transactions where id = p_mine for update;
  if b.id is null or m.id is null or b.deleted_at is not null or m.deleted_at is not null or b.account_id <> m.account_id then
    raise exception 'both rows must be live rows of one account' using errcode = '22023';
  end if;
  if b.transfer_id is not null or b.is_split then
    raise exception 'the bank''s row is a transfer or a split; undo that in the register first' using errcode = '22023';
  end if;
  v_plain := m.transfer_id is null and not m.is_split;
  v_keep := not v_plain or m.cleared = 'reconciled';
  update public.transactions x
  set bank_reference = null, pending_key = null, source_id = null, deleted_at = pg_catalog.now(), needs_review = null,
      source_ref = coalesce(x.source_ref, '{}') || jsonb_build_object('joined_into', p_mine)
  where x.id = b.id;
  update public.bank_rows set transaction_id = m.id where transaction_id = b.id;
  update public.transactions x
  set amount = case when v_keep then x.amount else b.amount end,
      amount_budget_overridden = case when not v_keep and x.amount <> b.amount then false else x.amount_budget_overridden end,
      needs_review = case when v_keep and x.amount <> b.amount then 'bank_amount_changed' else x.needs_review end,
      date = case when not v_plain or x.cleared = 'reconciled' then x.date else b.date end,
      bank_date = b.bank_date, bank_status = b.bank_status,
      cleared = case when x.cleared = 'reconciled' then x.cleared when b.bank_status = 'booked' then 'cleared' else x.cleared end,
      bank_reference = b.bank_reference, pending_key = b.pending_key, source_id = coalesce(x.source_id, b.source_id),
      bank_payee_raw = b.bank_payee_raw, bank_memo = b.bank_memo,
      counterparty_key = coalesce(x.counterparty_key, b.counterparty_key),
      last_seen_at = b.last_seen_at, pending_missed_at = b.pending_missed_at,
      category_id = case when x.category_id is null and v_plain then b.category_id else x.category_id end,
      source_ref = coalesce(x.source_ref, '{}') || private.bank_extras(b.source_ref)
                   || jsonb_build_object('matched', private.matched_record(m, b.amount, b.import_source::text,
                                                                           b.import_batch_id, p_how))
  where x.id = m.id;
end $$;

-- "Not the same payment": the row a bank or CSV row joined gets back its amount, date and cleared
-- state from source_ref.matched and keeps the bank's keys apart; a new unapproved row takes the
-- bank's part (the amount the bank sent, matched.bank_amount, whatever the person did to the row
-- since) with the payee and category the rules give it. Returns the new row's id.
create function private.unmatch_row(p_txn uuid) returns uuid
language plpgsql set search_path = '' as $$
declare
  m public.transactions;
  v_matched jsonb;
  v_plain boolean;
  v_bank_amount bigint;
  v_day date;
  v_on_budget boolean;
  v_currency text;
  v_budget_currency text;
  v_amount_budget bigint;
  v_rules record;
  v_keys jsonb;
  v_id uuid;
begin
  select * into m from public.transactions where id = p_txn for update;
  v_matched := m.source_ref -> 'matched';
  if v_matched is null then
    raise exception 'no bank payment joined this row' using errcode = '22023';
  end if;
  if m.cleared = 'reconciled' then
    raise exception 'a reconciled row stays as it is' using errcode = '22023';
  end if;
  v_plain := m.transfer_id is null and not m.is_split;
  v_bank_amount := coalesce((v_matched ->> 'bank_amount')::bigint, m.amount);
  v_day := coalesce(m.bank_date, m.date);
  select a.on_budget, a.currency, b.currency into v_on_budget, v_currency, v_budget_currency
  from public.accounts a join public.budgets b on b.id = a.budget_id where a.id = m.account_id;
  v_keys := coalesce(m.source_ref -> 'kept_apart', '[]') || private.bank_keys(m);

  -- the person's row first, so the bank's keys are free for the new one
  update public.transactions x
  set amount = case when v_plain then (v_matched ->> 'amount')::bigint else x.amount end,
      amount_budget = case when v_plain and (v_matched ->> 'overridden')::boolean then (v_matched ->> 'amount_budget')::bigint
                           else x.amount_budget end,
      amount_budget_overridden = case when v_plain then coalesce((v_matched ->> 'overridden')::boolean, false)
                                      else x.amount_budget_overridden end,
      date = case when v_plain then (v_matched ->> 'date')::date else x.date end,
      cleared = (v_matched ->> 'cleared')::public.cleared_state,
      bank_status = null, bank_date = null, bank_reference = null, pending_key = null,
      source_id = v_matched ->> 'source_id', bank_payee_raw = null, bank_memo = null, counterparty_key = null,
      last_seen_at = null, pending_missed_at = null,
      needs_review = case when x.needs_review in ('bank_amount_changed', 'bank_reverted') then null else x.needs_review end,
      source_ref = (coalesce(x.source_ref, '{}') - 'matched' - 'raw' - 'pending_ref' - 'pending_key' - 'csv_id' - 'mcc')
                   || jsonb_build_object('kept_apart', v_keys)
  where x.id = m.id;

  v_amount_budget := case when v_currency = v_budget_currency then v_bank_amount
                          else private.to_budget(v_bank_amount, private.fx_rate(v_currency, v_day)) end;
  select * into v_rules from private.payee_rules(m.budget_id, m.bank_payee_raw, v_on_budget, false, v_amount_budget,
                                                 null, null, null,
                                                 coalesce(private.bank_of_account(m.account_id), v_matched ->> 'source'),
                                                 m.counterparty_key, m.account_id, v_bank_amount, v_day,
                                                 m.source_ref ->> 'mcc');
  insert into public.transactions (budget_id, account_id, date, bank_date, payee_id, amount, amount_budget, category_id,
                                   cleared, approved, bank_memo, bank_payee_raw, bank_status, import_source,
                                   bank_reference, source_id, pending_key, last_seen_at, pending_missed_at,
                                   source_ref, import_batch_id, counterparty_key)
  values (m.budget_id, m.account_id, v_day, m.bank_date, v_rules.payee, v_bank_amount, null, v_rules.category,
          case when m.bank_status = 'pending' then 'uncleared' else 'cleared' end::public.cleared_state, false,
          m.bank_memo, m.bank_payee_raw, m.bank_status, coalesce(v_matched ->> 'source', 'enable_banking')::public.import_source,
          m.bank_reference, case when m.source_id is distinct from v_matched ->> 'source_id' then m.source_id end,
          m.pending_key, m.last_seen_at, m.pending_missed_at,
          private.bank_extras(m.source_ref)
            || jsonb_strip_nulls(jsonb_build_object('rule', v_rules.rule, 'payee_match', v_rules.payee_match,
                                                    'confidence', v_rules.confidence, 'suggestions', v_rules.suggestions,
                                                    'unmatched_from', m.id)),
          nullif(v_matched ->> 'batch', '')::uuid, m.counterparty_key)
  returning id into v_id;
  return v_id;
end $$;

-- 2. import_rows ---------------------------------------------------------------------------------------

create or replace function public.import_rows(p_batch uuid, p_rows jsonb, p_commit boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_caller text := private.import_caller();
  v_spec jsonb;
  v_rows jsonb;
  v_today date;
  v_new_batch boolean := false;
  v_budget uuid;
  v_account uuid;
  v_source public.import_source;
  acct record;
  r record;
  t record;
  bad record;
  v_payee_norm text;
  v_sid text;
  v_ref text;
  v_pkey text;
  v_key text;
  v_prefix text;
  v_id uuid;
  v_twin uuid;
  v_twin_is_bank boolean;
  v_link uuid;
  v_amount_budget bigint;
  v_rules record;
  v_held_reason text;
  v_claimed uuid[] := '{}';
  v_touched uuid[] := '{}';
  v_linked uuid[] := '{}';
  v_hits uuid[] := '{}';
  v_held_keys text[];
  v_dismissed_keys text[];
  v_cands uuid[];
  v_held_rows jsonb := '[]';
  n_rows int := 0; n_new int := 0; n_pending int := 0; n_dup int := 0; n_matched int := 0; n_reverted int := 0;
  n_skipped int := 0; n_held int := 0; n_transfers int := 0; n_ambiguous int := 0; n_auto int := 0;
  v_result jsonb;
  v_ptsb boolean := false;
  v_batch_refs text[] := '{}';
  v_dup_of uuid;
  n_possible int := 0;
  v_dup_lines int[] := '{}';
  v_payee_source text;
  n_suggested int := 0;
  v_pref text;
  v_keys text[];
  v_match uuid;
  n_updated int := 0;
  n_match int := 0;
  v_reserved uuid[] := '{}';
  v_mine uuid;
  v_keep boolean;
begin
  if p_batch is null then
    raise exception 'p_batch is required' using errcode = '22004';
  end if;
  v_spec := case jsonb_typeof(p_rows) when 'array' then jsonb_build_object('rows', p_rows) when 'object' then p_rows end;
  v_rows := v_spec -> 'rows';
  if v_rows is null or jsonb_typeof(v_rows) <> 'array' then
    raise exception 'p_rows must be an array of rows or {today, account_id, file_name, rows}' using errcode = '22023';
  end if;
  v_today := coalesce((v_spec ->> 'today')::date, (pg_catalog.now() at time zone 'Europe/Dublin')::date);

  -- the batch, or a new one for an account
  select x.budget_id, x.account_id, x.source, x.status into t from public.import_batches x where x.id = p_batch for update;
  if found then
    if v_caller = 'user' and t.budget_id not in (select private.my_budget_ids()) then
      raise exception 'no import batch % in your budgets', p_batch using errcode = 'P0002';
    end if;
    if t.status <> 'preview' then
      raise exception 'import batch % is already %; start a new one', p_batch, t.status using errcode = '22023';
    end if;
    v_budget := t.budget_id;
    v_account := t.account_id;
    v_source := t.source;
  else
    v_new_batch := true;
    v_account := nullif(v_spec ->> 'account_id', '')::uuid;
    v_source := coalesce(nullif(v_spec ->> 'source', ''), 'csv')::public.import_source;
    if v_source not in ('csv', 'manual') then
      raise exception 'a % batch is created by its job before importing', v_source using errcode = '22023';
    end if;
    select a.budget_id into v_budget from public.accounts a
    where a.id = v_account and (v_caller <> 'user' or a.budget_id in (select private.my_budget_ids()));
    if not found then
      raise exception 'no account % in your budgets', v_account using errcode = 'P0002';
    end if;
  end if;
  if v_caller = 'user' then
    perform private.require_member(v_budget);
  end if;
  if v_account is null then
    raise exception 'import batch % names no account', p_batch using errcode = '22023';
  end if;
  if v_source = 'broker_api' then
    raise exception 'broker balances are adjustments, not rows (rules §9)' using errcode = '22023';
  end if;
  select a.id, a.on_budget, a.currency, greatest(a.opened_on, a.cutover_on) as holds_before, a.closed_at,
         b.currency as budget_currency into acct
  from public.accounts a join public.budgets b on b.id = a.budget_id where a.id = v_account;
  if acct.closed_at is not null then
    raise exception 'the account is closed; nothing can be imported into it' using errcode = '22023';
  end if;
  -- the payee text is cleaned for the account's bank when a feed names it (bank-sync.md §5)
  v_payee_source := coalesce(private.bank_of_account(v_account), v_source::text);

  -- every row must be a normalised row
  select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
  where not (jsonb_typeof(x.e) = 'object'
             and coalesce(x.e ->> 'date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             and jsonb_typeof(x.e -> 'amount') = 'number' and (x.e ->> 'amount') ~ '^-?[0-9]{1,15}$'
             and coalesce(x.e ->> 'status', 'booked') in ('booked', 'pending', 'reverted')
             and (x.e ->> 'transaction_date' is null or x.e ->> 'transaction_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$')
             and (x.e ->> 'counterparty_key' is null or x.e ->> 'counterparty_key' ~ '^[0-9a-f]{16}$')
             and (x.e ->> 'merchant_category_code' is null or x.e ->> 'merchant_category_code' ~ '^[0-9]{4}$'))
  limit 1;
  if found then
    raise exception 'row % is not a normalised row (date YYYY-MM-DD, amount in whole cents, status booked, pending or reverted, a counterparty_key of 16 hex characters, a merchant_category_code of 4 digits)',
      coalesce(bad.e ->> 'line', bad.n::text) using errcode = '22023';
  end if;
  select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
  where upper(nullif(x.e ->> 'currency', '')) is distinct from acct.currency and nullif(x.e ->> 'currency', '') is not null
  limit 1;
  if found then
    raise exception 'row % is in %, the account in %; choose the account that holds this currency',
      coalesce(bad.e ->> 'line', bad.n::text), upper(bad.e ->> 'currency'), acct.currency using errcode = '22023';
  end if;

  -- Enable Banking rows (M3a): a booked row carries the eb: reference its job computed
  -- (bank-sync.md §4 step 1), a pending one none, because its §4.4 key is computed here and a
  -- reference would stop the booked row from converting it (step 2). Reverted is CSV only.
  if v_source = 'enable_banking' then
    select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
    where case coalesce(x.e ->> 'status', 'booked')
            when 'booked' then coalesce(x.e ->> 'bank_reference', '') not like 'eb:%'
            when 'pending' then x.e ->> 'bank_reference' is not null
            else true end
    limit 1;
    if found then
      raise exception 'bank row % needs an eb: reference when booked and none when pending (reverted rows are CSV only)',
        coalesce(bad.e ->> 'line', bad.n::text) using errcode = '22023';
    end if;
  end if;

  -- PTSB (bank-sync.md §4 step 1, M3b): Enable Banking synthesises PTSB's references, so an unseen
  -- one may name a row already imported under another reference. The references this batch
  -- lists are never such a row: the bank listed that row too.
  if v_source = 'enable_banking' then
    v_ptsb := exists (select 1 from public.bank_accounts ba join public.bank_connections c on c.id = ba.connection_id
                      where ba.account_id = v_account and private.is_ptsb(c.aspsp_name));
    v_batch_refs := array(select x.e ->> 'bank_reference' from jsonb_array_elements(v_rows) x(e)
                          where nullif(x.e ->> 'bank_reference', '') is not null);
  end if;

  perform pg_advisory_xact_lock(4203, hashtext(v_budget::text));
  -- the keys of this account's rows still held from earlier uploads (resolved when they arrive)
  v_held_keys := array(select br.payload ->> 'key' from public.bank_rows br
                       join public.import_batches ib on ib.id = br.import_batch_id
                       where ib.account_id = v_account and br.transaction_id is null and br.held_reason is not null
                         and br.held_reason <> 'dismissed');
  -- the keys of rows a person said are already in the budget (resolve_held_row): duplicates from now on
  v_dismissed_keys := array(select br.payload ->> 'key' from public.bank_rows br
                            join public.import_batches ib on ib.id = br.import_batch_id
                            where ib.account_id = v_account and br.held_reason = 'dismissed');

  begin  -- a savepoint: a dry run ends by rolling it back
    if v_new_batch then
      insert into public.import_batches (id, budget_id, account_id, source, file_name, created_by)
      values (p_batch, v_budget, v_account, v_source, nullif(left(v_spec ->> 'file_name', 200), ''), private.actor());
    end if;

    -- pending rows go first, so the app-made row each booked row of this batch would meet is
    -- reserved for it: a pending row of the same amount later in the batch cannot take it
    if v_source <> 'manual' and exists (select 1 from jsonb_array_elements(v_rows) e where e ->> 'status' = 'pending')
       and exists (select 1 from jsonb_array_elements(v_rows) e where coalesce(e ->> 'status', 'booked') = 'booked') then
      for t in
        select (e ->> 'date')::date as day, (e ->> 'transaction_date')::date as tday, (e ->> 'amount')::bigint as amount,
               coalesce(public.normalise_payee(e ->> 'payee_raw'), '') as payee_norm,
               array_remove(array[nullif(e ->> 'bank_reference', ''),
                                  'ref:' || nullif(btrim(e ->> 'entry_reference'), '')], null) as keys
        from jsonb_array_elements(v_rows) with ordinality j(e, n)
        where coalesce(e ->> 'status', 'booked') = 'booked' and (e ->> 'amount')::bigint <> 0 and (e ->> 'date')::date <= v_today
        order by n
      loop
        v_mine := private.app_made_twin(v_account, t.amount, t.day, t.tday, t.payee_norm, t.keys, v_reserved, p_batch);
        if v_mine is not null then
          v_reserved := v_reserved || v_mine;
        end if;
      end loop;
    end if;

    for r in
      with x as (
        select e, n, coalesce(nullif(e ->> 'line', '')::int, n::int) as line, (e ->> 'date')::date as day,
               (e ->> 'transaction_date')::date as tday, (e ->> 'amount')::bigint as amount,
               coalesce(e ->> 'status', 'booked') as status, coalesce((e ->> 'fee')::boolean, false) as fee,
               nullif(btrim(e ->> 'payee_raw'), '') as payee_raw, nullif(btrim(e ->> 'memo'), '') as memo,
               nullif(e ->> 'bank_reference', '') as bank_reference, nullif(e ->> 'source_id', '') as source_id,
               public.normalise_payee(e ->> 'payee_raw') as payee_norm,
               left(pg_catalog.md5(btrim(regexp_replace(coalesce(e ->> 'payee_raw', ''), '[ \t\r\n]+', ' ', 'g'))), 8) as payee_tag,
               upper(nullif(btrim(e ->> 'original_currency'), '')) as orig_ccy,
               nullif(e ->> 'counterparty_key', '') as counterparty_key,
               nullif(e ->> 'merchant_category_code', '') as mcc,
               -- the bank's own reference (bank-sync.md §4 "Rows the app wrote meet the bank's")
               case when v_source = 'enable_banking' then nullif(btrim(e ->> 'entry_reference'), '') end as entry_ref
        from jsonb_array_elements(v_rows) with ordinality as j(e, n)
      )
      select x.*,
             row_number() over (partition by x.status, x.day, x.amount, x.payee_tag, x.fee order by x.n) as occ,
             row_number() over (partition by x.status, coalesce(x.tday, x.day), x.amount, x.payee_norm order by x.n) as occ_pending,
             count(*) over (partition by x.status, x.entry_ref) as ref_n
      from x
      order by case x.status when 'pending' then 0 when 'reverted' then 1 else 2 end, x.n
    loop
      n_rows := n_rows + 1;
      -- amount 0 moves no money (a card check): never a row, never held
      if r.amount = 0 then
        n_skipped := n_skipped + 1;
        continue;
      end if;
      v_payee_norm := coalesce(r.payee_norm, '');
      v_ref := r.bank_reference;
      v_sid := case when v_source = 'csv' and r.status = 'booked'
                    then format('csv:%s:%s:%s:%s:%s', v_account, to_char(r.day, 'YYYY-MM-DD'), r.amount, r.payee_tag, r.occ)
                         || case when r.fee then ':fee' else '' end
                    else r.source_id end;
      v_prefix := format('p:%s:%s:%s:%s:', v_account, to_char(coalesce(r.tday, r.day), 'YYYY-MM-DD'), r.amount, v_payee_norm);
      v_pkey := case when r.status = 'pending' then v_prefix || r.occ_pending end;
      v_key := coalesce(v_ref, v_sid, v_pkey, format('r:%s:%s:%s:%s', r.status, to_char(r.day, 'YYYY-MM-DD'), r.amount, r.occ));
      -- a pending row's reference, unless two pending rows of this fetch carry it
      v_pref := case when r.status = 'pending' and r.entry_ref is not null and r.ref_n = 1 then r.entry_ref end;
      -- the keys a person kept apart from (unmatch_transaction) stop a claim of their row
      v_keys := array_remove(array[v_ref, v_sid, v_pkey, 'ref:' || r.entry_ref], null);
      v_held_reason := null;
      v_id := null;
      v_dup_of := null;
      v_match := null;

      -- reverted: the pending twin goes (Revolut REVERTED, bank-sync.md §4 CSV rows); a typed or
      -- scheduled row a pending row joined gets the person's row back and only the bank's part goes
      if r.status = 'reverted' then
        select x.id, x.transfer_id, x.cleared, x.source_ref ? 'matched' as met into t from public.transactions x
        where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
          and left(x.pending_key, length(v_prefix)) = v_prefix and x.id <> all(v_claimed)
          and x.import_batch_id is distinct from p_batch
        order by x.created_at, x.id limit 1
        for update;
        if found then
          if t.transfer_id is not null or (t.met and t.cleared = 'reconciled') then
            update public.transactions set needs_review = 'bank_reverted' where id = t.id;
          elsif t.met then
            v_mine := private.unmatch_row(t.id);
            update public.transactions x
            set deleted_at = pg_catalog.now(), source_ref = coalesce(x.source_ref, '{}') || jsonb_build_object('reverted', 'csv')
            where x.id = v_mine;
          else
            update public.transactions set deleted_at = pg_catalog.now() where id = t.id;
          end if;
          v_claimed := v_claimed || t.id;
          n_reverted := n_reverted + 1;
        else
          n_skipped := n_skipped + 1;
        end if;
        continue;
      end if;

      if r.day > v_today then
        v_held_reason := 'future_date';
      else
        -- 1. exact id
        if v_ref is not null then
          select x.id, x.amount, x.is_split, x.transfer_id into t from public.transactions x
          where x.account_id = v_account and x.bank_reference = v_ref for update;
          if found then
            update public.transactions x
            set bank_memo = coalesce(r.memo, x.bank_memo), bank_date = r.day, last_seen_at = pg_catalog.now(),
                amount = case when t.is_split or t.transfer_id is not null then x.amount else r.amount end,
                amount_budget_overridden = case when x.amount <> r.amount and not t.is_split and t.transfer_id is null
                                                then false else x.amount_budget_overridden end,
                needs_review = case when x.amount <> r.amount and (t.is_split or t.transfer_id is not null)
                                    then 'bank_amount_changed' else x.needs_review end,
                source_ref = case when x.source_ref ? 'matched'
                                  then jsonb_set(x.source_ref, '{matched,bank_amount}', to_jsonb(r.amount)) else x.source_ref end
            where x.id = t.id and x.deleted_at is null
              and (x.bank_memo, x.bank_date, x.amount) is distinct from (coalesce(r.memo, x.bank_memo), r.day, r.amount);
            v_id := t.id;
          end if;
        end if;
        if v_id is null and v_ref is not null and v_source = 'enable_banking' then
          -- a reference the person confirmed repeats a row (resolve_possible_duplicate): that row
          select br.transaction_id into v_id from public.bank_rows br
          join public.import_batches ib on ib.id = br.import_batch_id
          where ib.account_id = v_account and br.held_reason = 'possible_duplicate' and br.transaction_id is not null
            and br.payload ->> 'key' = v_ref
          limit 1;
        end if;
        if v_id is null and v_sid is not null then
          select x.id into v_id from public.transactions x where x.account_id = v_account and x.source_id = v_sid;
          if v_id is null then
            select x.id into v_id from public.transactions x
            where x.account_id = v_account and x.source_ref ? 'csv_id' and x.source_ref ->> 'csv_id' = v_sid
            limit 1;
          end if;
        end if;
        if v_id is null and v_pkey is not null then
          select x.id, x.deleted_at, x.last_seen_at into t from public.transactions x
          where x.account_id = v_account and x.pending_key = v_pkey;
          if found then
            v_id := t.id;
            if t.deleted_at is null and (t.last_seen_at is null or (t.last_seen_at at time zone 'Europe/Dublin')::date < v_today) then
              update public.transactions set last_seen_at = pg_catalog.now() where id = t.id;
            end if;
          else
            select x.id into v_id from public.transactions x
            where x.account_id = v_account and x.source_ref ? 'pending_key' and x.source_ref ->> 'pending_key' = v_pkey
            limit 1;
          end if;
        end if;
        -- 4. the same payment with a new amount: a live pending row under the bank's reference
        -- (a pre-authorisation that became the final charge) takes the new amount in place
        if v_id is null and v_pref is not null then
          select x.id, x.amount, x.is_split, x.transfer_id, x.pending_key, x.source_ref ? 'matched' as met,
                 x.is_split or x.transfer_id is not null or x.cleared = 'reconciled' as keep into t
          from public.transactions x
          where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
            and x.source_ref ->> 'pending_ref' = v_pref and sign(x.amount) = sign(r.amount)
            and x.bank_date between coalesce(r.tday, r.day) - 7 and coalesce(r.tday, r.day) + 7
            and lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm)
            and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
          order by x.created_at, x.id
          limit 1
          for update of x;
          if found then
            -- a split, a transfer side or a reconciled row keeps its amount and is flagged
            update public.transactions x
            set amount = case when t.keep then x.amount else r.amount end,
                amount_budget_overridden = case when x.amount <> r.amount and not t.keep
                                                then false else x.amount_budget_overridden end,
                needs_review = case when x.amount <> r.amount and t.keep then 'bank_amount_changed'
                                    when x.needs_review = 'possible_match' then null
                                    else x.needs_review end,
                bank_date = r.day, pending_key = v_pkey, last_seen_at = pg_catalog.now(), pending_missed_at = null,
                bank_payee_raw = coalesce(r.payee_raw, x.bank_payee_raw), bank_memo = coalesce(r.memo, x.bank_memo),
                counterparty_key = coalesce(x.counterparty_key, r.counterparty_key),
                source_ref = (case when x.needs_review = 'possible_match' then coalesce(x.source_ref, '{}') - 'match_of'
                                   else coalesce(x.source_ref, '{}') end)
                             || jsonb_build_object('pending_key', t.pending_key)
                             || case when jsonb_typeof(r.e -> 'raw') = 'object' then jsonb_build_object('raw', r.e -> 'raw') else '{}' end
                             || case when t.met then jsonb_build_object('matched',
                                       jsonb_set(x.source_ref -> 'matched', '{bank_amount}', to_jsonb(r.amount))) else '{}' end
            where x.id = t.id;
            v_id := t.id;
            if t.amount <> r.amount then
              n_updated := n_updated + 1;
              -- a row the bank made meets an app-made row of the new amount: that row takes its place
              if not t.met and not t.keep and v_source <> 'manual' then
                v_twin := private.app_made_twin(v_account, r.amount, coalesce(r.tday, r.day), r.day, v_payee_norm,
                                                v_keys || array['ref:' || v_pref, t.pending_key], v_claimed || v_reserved,
                                                p_batch);
                if v_twin is not null then
                  perform private.join_bank_row(t.id, v_twin, 'amount_update');
                  v_claimed := v_claimed || v_twin;
                  v_id := v_twin;
                end if;
              end if;
            end if;
          end if;
        end if;
        if v_id is not null then
          n_dup := n_dup + 1;
          v_dup_lines := v_dup_lines || r.line;
          v_claimed := v_claimed || v_id;
          if v_key = any(v_held_keys) then
            update public.bank_rows br set transaction_id = v_id
            from public.import_batches ib
            where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
              and br.held_reason is not null and br.payload ->> 'key' = v_key;
          end if;
          continue;
        end if;
        -- a row the person said is already in the budget comes back (a re-consent, the sync overlap)
        if v_key = any(v_dismissed_keys) then
          n_dup := n_dup + 1;
          v_dup_lines := v_dup_lines || r.line;
          continue;
        end if;

        -- 2. a pending twin, 3. an unlinked twin (booked rows; a manual batch claims nothing). A
        -- split parent is one row of its total: claimed by it, exactly (its lines keep their sum)
        v_twin := null;
        v_twin_is_bank := false;
        if r.status = 'booked' and v_source = 'enable_banking' and r.entry_ref is not null then
          -- the pending row under the booked row's own reference, whatever the two amounts
          select x.id into v_twin from public.transactions x
          where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending' and x.kind = 'normal'
            and x.source_ref ->> 'pending_ref' = r.entry_ref and sign(x.amount) = sign(r.amount)
            and x.bank_date between coalesce(r.tday, r.day) - 7 and coalesce(r.tday, r.day) + 7
            and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
          order by x.created_at, x.id
          limit 1
          for update of x;
        end if;
        if v_twin is null and r.status = 'booked' and v_source <> 'manual' then
          select x.id into v_twin from public.transactions x
          where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
            and x.kind = 'normal'
            and (x.amount = r.amount
                 or (r.orig_ccy is not null and r.orig_ccy <> acct.currency and x.transfer_id is null
                     and not x.is_split and x.cleared <> 'reconciled'
                     and sign(x.amount) = sign(r.amount) and abs(x.amount - r.amount) * 100 <= abs(r.amount) * 3))
            and x.bank_date between coalesce(r.tday, r.day) - 3 and coalesce(r.tday, r.day) + 3
            and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
          order by abs(x.amount - r.amount),
                   (lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm) and v_payee_norm <> '') desc,
                   abs(x.bank_date - coalesce(r.tday, r.day)), x.created_at, x.id
          limit 1
          for update of x;
          v_twin_is_bank := false;
          -- PTSB: no pending twin, and a bank row this batch does not list has the same amount,
          -- bank date and payee: a possible duplicate, held instead of inserted
          if v_twin is null and v_ptsb and v_ref is not null
             and not coalesce(r.e ->> 'allow_duplicate' = 'true', false) then
            select x.id into v_dup_of from public.transactions x
            where x.account_id = v_account and x.deleted_at is null and x.bank_reference like 'eb:%'
              and x.bank_reference <> all(v_batch_refs) and x.amount = r.amount and x.bank_date = r.day
              and lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm)
              and x.id <> all(v_claimed)
            order by x.created_at, x.id
            limit 1
            for update of x;
          end if;
          if v_twin is null and v_dup_of is null then
            select x.id, x.bank_reference is not null into v_twin, v_twin_is_bank
            from public.transactions x
            left join public.payees p on p.id = x.payee_id
            where x.account_id = v_account and x.deleted_at is null and x.kind = 'normal'
              and x.amount = r.amount and x.bank_status is distinct from 'pending'
              and (x.bank_date between r.day - 1 and r.day + 1 or x.date between r.day - 1 and r.day + 1
                   -- a row the app wrote (typed, scheduled, a transfer side it made) that nothing has
                   -- met yet: 7 days from the booking or the transaction date
                   or (private.is_app_made(x, null)
                       and (x.date between r.day - 7 and r.day + 7
                            or (r.tday is not null and x.date between r.tday - 7 and r.tday + 7))))
              and not coalesce(x.source_ref -> 'kept_apart' ?| v_keys, false)
              and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
              and case when v_source = 'csv'
                       then coalesce(x.source_id, '') not like 'csv:%' and x.source_ref ->> 'csv_id' is null
                       else x.bank_reference is null
                            and (x.import_source in ('manual', 'scheduled', 'ynab', 'csv') or x.source_id like 'csv:%') end
            order by (lower(coalesce(public.normalise_payee(x.bank_payee_raw), p.name, '')) = lower(v_payee_norm)
                      and v_payee_norm <> '') desc,
                     least(abs(coalesce(x.bank_date, x.date) - r.day), abs(x.date - r.day),
                           abs(x.date - coalesce(r.tday, r.day))), x.is_split, x.created_at, x.id
            limit 1
            for update of x;
          end if;
        end if;
        if v_twin is not null then
          v_claimed := v_claimed || v_twin;
          if v_twin_is_bank and v_source = 'csv' then
            n_dup := n_dup + 1;  -- the bank already delivered it
            v_dup_lines := v_dup_lines || r.line;
          else
            -- a pending row the bank made, met by nothing: the booking looks for an app-made row below
            select x.bank_status = 'pending' and not coalesce(x.source_ref ? 'matched', false) and x.transfer_id is null
                     and not x.is_split and x.cleared <> 'reconciled' as bank_pending,
                   array_remove(array[x.pending_key, 'ref:' || (x.source_ref ->> 'pending_ref')], null) as keys,
                   x.transfer_id is not null or x.is_split or x.cleared = 'reconciled' as keep
            into t from public.transactions x where x.id = v_twin;
            update public.transactions x
            set bank_status = 'booked', bank_date = r.day,
                date = case when x.transfer_id is not null or x.is_split or x.cleared = 'reconciled' then x.date
                            else r.day end,
                cleared = case when x.cleared = 'reconciled' then x.cleared else 'cleared' end,
                pending_key = null,
                amount = case when t.keep then x.amount else r.amount end,
                amount_budget_overridden = case when not t.keep and x.amount <> r.amount
                                                then false else x.amount_budget_overridden end,
                -- only a claim by the bank's reference can meet a split, a transfer side or a
                -- reconciled row of another amount: it keeps its own
                needs_review = case when t.keep and x.amount <> r.amount
                                    then 'bank_amount_changed' else x.needs_review end,
                bank_reference = coalesce(x.bank_reference, v_ref),
                source_id = coalesce(x.source_id, v_sid),
                source_ref = nullif(coalesce(x.source_ref, '{}')
                                    || case when v_sid is not null and x.source_id is not null and x.source_id <> v_sid
                                            then jsonb_build_object('csv_id', v_sid) else '{}' end
                                    || case when x.pending_key is not null
                                            then jsonb_build_object('pending_key', x.pending_key) else '{}' end
                                    || case when jsonb_typeof(r.e -> 'raw') = 'object'
                                            then jsonb_build_object('raw', r.e -> 'raw') else '{}' end
                                    -- a row the app wrote records how the person had it (unmatch_transaction)
                                    || case when x.source_ref ? 'matched' or private.is_app_made(x, null)
                                            then jsonb_build_object('matched',
                                                   private.matched_record(x, r.amount, v_source::text, p_batch, 'booked'))
                                            else '{}' end,
                                    '{}'::jsonb),
                bank_payee_raw = coalesce(r.payee_raw, x.bank_payee_raw),
                bank_memo = coalesce(r.memo, x.bank_memo),
                counterparty_key = coalesce(x.counterparty_key, r.counterparty_key),
                last_seen_at = pg_catalog.now()
            where x.id = v_twin;
            -- the booking of a pending row the bank made meets an app-made row of the booked amount
            -- (typed after the pending row arrived, or a hold's final charge): that row takes its place
            if t.bank_pending then
              v_mine := private.app_made_twin(v_account, r.amount, r.day, r.tday, v_payee_norm, v_keys || t.keys,
                                              v_claimed || v_reserved, p_batch);
              if v_mine is not null then
                perform private.join_bank_row(v_twin, v_mine, 'booked');
                v_claimed := v_claimed || v_mine;
                v_twin := v_mine;
              end if;
            end if;
            v_touched := v_touched || v_twin;
            n_matched := n_matched + 1;
            v_dup_lines := v_dup_lines || r.line;
          end if;
          if v_key = any(v_held_keys) then
            update public.bank_rows br set transaction_id = v_twin
            from public.import_batches ib
            where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
              and br.held_reason is not null and br.payload ->> 'key' = v_key;
          end if;
          continue;
        end if;

        -- 4. a pending row meets a row the app wrote of the same amount within 7 days: that row
        -- becomes the pending one, and at booking step 2 converts it
        if r.status = 'pending' and v_source <> 'manual' then
          v_twin := private.app_made_twin(v_account, r.amount, r.day, r.tday, v_payee_norm, v_keys, v_claimed || v_reserved,
                                          p_batch);
          if v_twin is not null then
            update public.transactions x
            set bank_status = 'pending', bank_date = r.day,
                date = case when x.transfer_id is not null or x.is_split or x.cleared = 'reconciled' then x.date else r.day end,
                pending_key = v_pkey, last_seen_at = pg_catalog.now(), pending_missed_at = null,
                bank_payee_raw = r.payee_raw, bank_memo = r.memo,
                counterparty_key = coalesce(x.counterparty_key, r.counterparty_key),
                source_ref = coalesce(x.source_ref, '{}')
                             || jsonb_strip_nulls(jsonb_build_object('pending_ref', v_pref, 'mcc', r.mcc))
                             || case when jsonb_typeof(r.e -> 'raw') = 'object' then jsonb_build_object('raw', r.e -> 'raw') else '{}' end
                             || jsonb_build_object('matched', private.matched_record(x, r.amount, v_source::text, p_batch, 'pending'))
            where x.id = v_twin;
            v_claimed := v_claimed || v_twin;
            n_matched := n_matched + 1;
            v_dup_lines := v_dup_lines || r.line;
            if v_key = any(v_held_keys) then
              update public.bank_rows br set transaction_id = v_twin
              from public.import_batches ib
              where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
                and br.held_reason is not null and br.payload ->> 'key' = v_key;
            end if;
            continue;
          end if;
        end if;

        if v_dup_of is not null then
          v_claimed := v_claimed || v_dup_of;
          update public.transactions set needs_review = 'possible_duplicate' where id = v_dup_of and needs_review is null;
          v_held_reason := 'possible_duplicate';
          n_possible := n_possible + 1;
        elsif r.day < acct.holds_before and not coalesce(r.e ->> 'allow_before_opening' = 'true', false) then
          v_held_reason := 'before_opening';
        end if;
      end if;

      -- held: kept once in bank_rows for review (an upload of the same file adds nothing)
      if v_held_reason is not null then
        n_held := n_held + 1;
        v_held_rows := v_held_rows || jsonb_build_object('line', r.line, 'date', r.day, 'amount', r.amount,
                                                          'payee_raw', r.payee_raw, 'status', r.status,
                                                          'reason', v_held_reason);
        if not v_key = any(v_held_keys) then
          insert into public.bank_rows (import_batch_id, bank_status, booking_date, transaction_date, amount, currency,
                                        payee_raw, memo, entry_reference, payload, held_reason)
          values (p_batch, r.status::public.bank_status, case when r.status = 'booked' then r.day end,
                  coalesce(r.tday, r.day), r.amount, acct.currency, r.payee_raw, r.memo, v_ref,
                  r.e || jsonb_build_object('key', v_key)
                    || case when v_dup_of is not null then jsonb_build_object('duplicate_of', v_dup_of) else '{}' end,
                  v_held_reason);
          v_held_keys := v_held_keys || v_key;
        end if;
        continue;
      end if;

      -- 4, 5. a new row
      v_amount_budget := case when acct.currency = acct.budget_currency then r.amount
                              else private.to_budget(r.amount, private.fx_rate(acct.currency, r.day)) end;
      -- §5–§6: a person's rule, then the history signals (bank-sync.md §6 "Categories from history")
      select * into v_rules from private.payee_rules(v_budget, r.payee_raw, acct.on_budget, acct.on_budget,
                                                     v_amount_budget, p_batch, null, null,
                                                     v_payee_source, r.counterparty_key,
                                                     v_account, r.amount, r.day, r.mcc);
      -- a row the app wrote with a close amount and the same payee: ask instead of guessing
      if v_source <> 'manual' then
        v_match := private.near_app_made(v_account, r.amount, r.day, r.tday, v_rules.payee, v_payee_norm, v_keys,
                                         v_claimed || v_reserved, p_batch);
      end if;
      insert into public.transactions (budget_id, account_id, date, bank_date, payee_id, amount, amount_budget,
                                       category_id, cleared, approved, bank_memo, bank_payee_raw, bank_status,
                                       import_source, bank_reference, source_id, pending_key, last_seen_at,
                                       source_ref, import_batch_id, counterparty_key, needs_review)
      values (v_budget, v_account, r.day, r.day, v_rules.payee, r.amount, null, v_rules.category,
              case when r.status = 'pending' then 'uncleared' else 'cleared' end::public.cleared_state,
              v_rules.approve, r.memo, r.payee_raw, r.status::public.bank_status, v_source, v_ref, v_sid, v_pkey,
              pg_catalog.now(),
              jsonb_strip_nulls(jsonb_build_object('line', r.line, 'rule', v_rules.rule, 'payee_match', v_rules.payee_match,
                                                   'confidence', v_rules.confidence, 'runner_up', v_rules.runner_up,
                                                   'suggestions', v_rules.suggestions, 'mcc', r.mcc,
                                                   'pending_ref', v_pref, 'match_of', v_match))
                || case when jsonb_typeof(r.e -> 'raw') = 'object' then jsonb_build_object('raw', r.e -> 'raw') else '{}' end,
              p_batch, r.counterparty_key, case when v_match is not null then 'possible_match' end)
      returning id into v_id;
      n_new := n_new + 1;
      if v_match is not null then
        n_match := n_match + 1;
      end if;
      if r.status = 'pending' then
        n_pending := n_pending + 1;
      else
        v_touched := v_touched || v_id;
      end if;
      if v_rules.approve then
        n_auto := n_auto + 1;
      end if;
      if v_rules.rule in ('refund', 'amount_band', 'history', 'mcc') then
        n_suggested := n_suggested + 1;
      end if;
      if v_rules.matched_alias is not null then
        v_hits := v_hits || v_rules.matched_alias;
      end if;
      if v_key = any(v_held_keys) then
        update public.bank_rows br set transaction_id = v_id
        from public.import_batches ib
        where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
          and br.held_reason is not null and br.payload ->> 'key' = v_key;
      end if;
    end loop;

    -- 4 (M3b): with pending_window, this batch is a fetch's whole pending list for the window from
    -- pending_window.from (null: the whole history): a pending bank row of the account it does not
    -- list was missed once more, one it lists starts again
    if v_source = 'enable_banking' and v_spec ? 'pending_window' then
      perform private.mark_pending_missed(v_account, v_claimed, p_batch,
                                          nullif(v_spec #>> '{pending_window,from}', '')::date, v_today);
    end if;

    -- 7. transfer matching for the batch's new and converted booked rows
    for t in
      select x.id from unnest(v_touched) with ordinality u(id, k)
      join public.transactions x on x.id = u.id
      where x.deleted_at is null and x.bank_status = 'booked' and x.kind = 'normal' and not x.is_split
        and x.transfer_id is null
      order by u.k
    loop
      continue when t.id = any(v_linked);
      v_cands := array(select private.transfer_candidates(t.id, v_linked));
      v_link := null;
      -- linked only when each row is the other's one candidate: a PTSB −50 facing two Revolut
      -- +50s (a top-up and a friend's payment) pairs with neither
      if cardinality(v_cands) = 1
         and array(select private.transfer_candidates(v_cands[1], v_linked)) = array[t.id] then
        begin  -- a savepoint per link: one that fails its checks is undone and flagged instead
          v_link := private.link_matched_transfer(t.id, v_cands[1]);
          if v_link is not null then
            set constraints public.transfer_check immediate;
            set constraints public.transfer_check deferred;
          end if;
        exception when sqlstate '23514' then
          v_link := null;
        end;
      end if;
      if v_link is not null then
        v_linked := v_linked || t.id || v_cands[1];
        n_transfers := n_transfers + 1;
        -- a transfer is no payment the person typed: the "Same payment" question goes
        update public.transactions x set needs_review = null, source_ref = x.source_ref - 'match_of'
        where x.id = t.id and x.needs_review = 'possible_match';
        if found then
          n_match := n_match - 1;
        end if;
      elsif cardinality(v_cands) > 0 then
        -- an open "Same payment" question is asked first
        update public.transactions set needs_review = 'transfer_ambiguous'
        where id = t.id and needs_review is distinct from 'possible_match';
        if found then
          n_ambiguous := n_ambiguous + 1;
        end if;
      end if;
    end loop;

    if v_ptsb then
      update public.transactions x set needs_review = null
      where x.account_id = v_account and x.needs_review = 'possible_duplicate'
        and not exists (select 1 from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
                        where ib.account_id = v_account and br.held_reason = 'possible_duplicate'
                          and br.transaction_id is null and br.payload ->> 'duplicate_of' = x.id::text);
      perform private.try_sync_alerts(array['possible_duplicate'], v_budget, null, v_today);
    end if;

    update public.payee_aliases a set hits = a.hits + h.n
    from (select x as id, count(*)::int as n from unnest(v_hits) x group by x) h
    where a.id = h.id;

    v_held_rows := coalesce((select jsonb_agg(h order by (h ->> 'line')::int) from jsonb_array_elements(v_held_rows) h), '[]');
    v_result := jsonb_build_object(
      'batch_id', p_batch, 'committed', p_commit, 'rows', n_rows, 'new', n_new, 'pending', n_pending,
      'duplicate', n_dup, 'matched', n_matched, 'reverted', n_reverted, 'skipped', n_skipped, 'held', n_held,
      'transfers', n_transfers, 'ambiguous', n_ambiguous, 'auto_approved', n_auto, 'possible_duplicate', n_possible,
      'suggested', n_suggested, 'updated', n_updated, 'possible_match', n_match,
      'held_rows', v_held_rows,
      'duplicate_lines', coalesce((select jsonb_agg(l order by l) from unnest(v_dup_lines) l), '[]'));

    if not p_commit then
      set constraints all immediate;  -- what the commit would check at its end; undone with the savepoint
      raise exception 'dry run' using errcode = 'EE001';
    end if;
    update public.import_batches
    set status = 'confirmed', row_count = n_rows, rows_new = n_new, rows_dup = n_dup + n_matched, rows_held = n_held
    where id = p_batch;
  exception when sqlstate 'EE001' then
    null;  -- the dry run's work is rolled back; v_result stays
  end;
  return v_result;
end $$;

comment on function public.import_rows(uuid, jsonb, boolean) is
  'The import pipeline (bank-sync.md §4–§7) for one batch of normalised rows: held, exact id, pending and unlinked twins (an unlinked twin is a migrated or CSV row within ±1 day, or a row the app wrote, typed or scheduled, within 7 days), insert, payee rules and payee identity (counterparty_key, name keys, similar payees: §5), auto-categorisation (a person''s rules, then refund, amount band, payee history, the learned default and the merchant category code: §6), transfer matching. A split parent is claimed by its total (steps 2 and 3; step 2 exactly) and keeps its lines, approval and date; a row of amount 0 is skipped; a row whose key was dismissed from the review list counts as a duplicate; step 0 holds a row dated before the later of the account''s opening date and its YNAB cutover (cutover_on), and allow_before_opening on a row passes it (resolve_held_row). Enable Banking batches: booked rows carry eb: references, pending rows none; ±3% on pending claims (not splits, not reconciled ones, nearest amount first) when the row shows another original currency; the raw bank row is kept in source_ref.raw and its merchant_category_code in source_ref.mcc; PTSB possible duplicates wait in bank_rows (possible_duplicate); with pending_window the batch is a fetch''s whole pending list and the account''s unlisted pending rows count a miss (step 4). Since 2026-10-26 (bank-sync.md §4 "Rows the app wrote meet the bank''s"): a pending row keeps its entry_reference as source_ref.pending_ref and a later fetch with a new amount updates that row (updated), re-checking for a row the app wrote; a booked row takes its pending row by that reference; a pending row claims a typed or scheduled row of the same amount within 7 days; a claim of such a row records source_ref.matched; a close amount with the same payee is inserted with needs_review possible_match and source_ref.match_of (possible_match). duplicate_lines lists the lines already in the register (duplicate and matched); suggested counts the new rows a history signal categorised. p_commit = false reports exactly what a commit would do and writes nothing. Security definer: a member of the batch''s budget, or the service role with app.job.';

-- 3. A typed row a bank pending row joined is the feed's pending row --------------------------------------

create or replace function private.mark_pending_missed(p_account uuid, p_seen uuid[], p_batch uuid, p_window_from date,
                                                       p_today date) returns int
language plpgsql set search_path = '' as $$
declare
  v_n int;
begin
  update public.transactions x set pending_missed_at = pg_catalog.now()
  where x.account_id = p_account and x.deleted_at is null and x.bank_status = 'pending'
    and coalesce(x.source_ref #>> '{matched,source}', x.import_source::text) = 'enable_banking'
    and x.id <> all(coalesce(p_seen, '{}'))
    -- a typed row has no batch: an empty fetch (p_batch null) counts its miss too
    and (p_batch is null or x.import_batch_id is distinct from p_batch)
    and (p_window_from is null or x.bank_date >= p_window_from)
    and (x.pending_missed_at is null or (x.pending_missed_at at time zone 'Europe/Dublin')::date < p_today);
  get diagnostics v_n = row_count;
  update public.transactions x set pending_missed_at = null
  where x.id = any(coalesce(p_seen, '{}')) and x.bank_status = 'pending' and x.pending_missed_at is not null;
  return v_n;
end $$;

create or replace function private.alert_conditions(p_kinds text[], p_budget uuid, p_connection uuid, p_today date)
returns table (user_id uuid, budget_id uuid, kind text, dedupe_key text, message text)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if p_budget is null then
    if 'consent_expiring' = any(p_kinds) then
      return query
        select c.owner_user_id, null::uuid, 'consent_expiring'::text, 'consent_expiring:' || c.id,
               'Your consent for ' || c.aspsp_name || ' ends on '
                 || to_char(c.valid_until at time zone 'Europe/Dublin', 'FMDD Mon YYYY')
                 || '; renew it from Bank connections.'
        from public.bank_connections c
        where c.status = 'expiring' and c.valid_until is not null and (p_connection is null or c.id = p_connection);
    end if;
    if 'needs_reconsent' = any(p_kinds) then
      return query
        select c.owner_user_id, null::uuid, 'needs_reconsent'::text, 'reconsent:' || c.id,
               'Your bank connection to ' || c.aspsp_name || ' needs to be renewed.'
        from public.bank_connections c
        where c.status = 'needs_reconsent' and (p_connection is null or c.id = p_connection);
    end if;
    if 'sync_failed' = any(p_kinds) then
      return query
        select c.owner_user_id, null::uuid, 'sync_failed'::text, 'sync_failed:' || c.id,
               'Bank sync for ' || c.aspsp_name || ' has not worked since '
                 || coalesce(to_char(s.ok_at at time zone 'Europe/Dublin', 'FMDD Mon HH24:MI'), 'it was connected')
                 || coalesce(' (' || s.last_code || ')', '') || '.'
        from public.bank_connections c
        cross join lateral (
          select greatest(c.last_success_at,
                          (select max(r.finished_at) from public.sync_runs r
                           where r.connection_id = c.id and r.status = 'ok')) as ok_at,
                 (select min(r.started_at) from public.sync_runs r where r.connection_id = c.id) as first_at,
                 (select r.error_code from public.sync_runs r
                  where r.connection_id = c.id and r.status <> 'running' order by r.started_at desc limit 1) as last_code
        ) s
        where c.status in ('active', 'expiring') and (p_connection is null or c.id = p_connection)
          and (coalesce(s.ok_at, s.first_at) < pg_catalog.now() - interval '24 hours'
               or (select count(*) = 2 and bool_and(l.status <> 'ok')
                   from (select r.status from public.sync_runs r
                         where r.connection_id = c.id and r.status <> 'running'
                           and r.error_code is distinct from 'superseded'
                         order by r.started_at desc limit 2) l));
    end if;
  end if;

  if p_connection is null then
    if 'review_pile' = any(p_kinds) then
      return query
        select m.user_id, b.id, 'review_pile'::text, 'review_pile:' || b.id,
               x.n || ' rows in ' || b.name || ' have waited more than a week to be approved.'
        from public.budgets b
        join lateral (select count(*)::int as n from public.transactions t
                      where t.budget_id = b.id and t.deleted_at is null and not t.approved
                        and t.created_at < pg_catalog.now() - interval '7 days') x on x.n >= 20
        join public.budget_members m on m.budget_id = b.id
        where not b.is_staging and (p_budget is null or b.id = p_budget);
    end if;
    if 'held_rows' = any(p_kinds) then
      return query
        with held as (
          -- an upload's or a fetch's held rows (before opening, dated ahead but due by now): the members
          select ib.budget_id, m.user_id
          from public.bank_rows r
          join public.import_batches ib on ib.id = r.import_batch_id
          join public.budget_members m on m.budget_id = ib.budget_id
          where r.transaction_id is null and r.held_reason is not null
            and r.held_reason not in ('preview', 'possible_duplicate', 'dismissed')
            and not (r.held_reason = 'future_date' and coalesce(r.booking_date, r.transaction_date, r.value_date) > p_today)
          union all
          -- a linked bank account's waiting rows: its connection's owner, who imports them
          select a.budget_id, c.owner_user_id
          from public.bank_rows r
          join public.bank_accounts ba on ba.id = r.bank_account_id
          join public.accounts a on a.id = ba.account_id
          join public.bank_connections c on c.id = ba.connection_id
          where r.transaction_id is null and r.held_reason = 'unmapped'
        )
        select h.user_id, b.id, 'held_rows'::text, 'held_rows:' || b.id,
               count(*) || case when count(*) = 1 then ' bank row waits' else ' bank rows wait' end
                 || ' outside the register of ' || b.name || '; see the review list.'
        from held h join public.budgets b on b.id = h.budget_id
        where not b.is_staging and (p_budget is null or b.id = p_budget)
        group by h.user_id, b.id, b.name;
    end if;
    if 'over_assigned' = any(p_kinds) then
      return query
        select m.user_id, b.id, 'over_assigned'::text, 'over_assigned:' || b.id,
               'Ready to Assign in ' || b.name || ' is negative in ' || x.months || '; assign less in later months.'
        from public.budgets b
        join lateral (select string_agg(to_char(e.month, 'FMMon YYYY'), ', ' order by e.month) as months
                      from private.engine_months(b.id, p_today, null) e
                      where e.month > private.month_of(p_today) and e.rta < 0) x on x.months is not null
        join public.budget_members m on m.budget_id = b.id
        where not b.is_staging and (p_budget is null or b.id = p_budget);
    end if;
    if 'pending_stale' = any(p_kinds) then
      return query
        select m.user_id, b.id, 'pending_stale'::text, 'pending_stale:' || b.id,
               x.n || case when x.n = 1 then ' pending row' else ' pending rows' end || ' in ' || b.name
                 || ' not seen at the bank for a week; dismiss on the review list what was reverted.'
        from public.budgets b
        join lateral (select count(*)::int as n from public.transactions t
                      where t.budget_id = b.id and t.deleted_at is null and t.bank_status = 'pending'
                        and case when coalesce(t.source_ref #>> '{matched,source}', t.import_source::text) = 'enable_banking'
                                 then t.pending_missed_at >= coalesce(t.last_seen_at, t.created_at) + interval '7 days'
                                 else t.last_seen_at < pg_catalog.now() - interval '7 days' end) x on x.n > 0
        join public.budget_members m on m.budget_id = b.id
        where not b.is_staging and (p_budget is null or b.id = p_budget);
    end if;
    if 'possible_duplicate' = any(p_kinds) then
      return query
        select m.user_id, b.id, 'possible_duplicate'::text, 'possible_duplicate:' || b.id,
               x.n || case when x.n = 1 then ' bank row' else ' bank rows' end || ' in ' || b.name
                 || ' may repeat a row already imported; check them on the review list.'
        from public.budgets b
        join lateral (select count(*)::int as n from public.bank_rows r
                      join public.import_batches ib on ib.id = r.import_batch_id
                      where ib.budget_id = b.id and r.held_reason = 'possible_duplicate' and r.transaction_id is null) x
          on x.n > 0
        join public.budget_members m on m.budget_id = b.id
        where not b.is_staging and (p_budget is null or b.id = p_budget);
    end if;
  end if;
end $$;

-- 4. v_review: pending and match ---------------------------------------------------------------------

create or replace view public.v_review with (security_invoker = true) as
select t.budget_id, b.name as budget_name, 'unapproved'::text as item, t.id as transaction_id, null::uuid as line_id,
       null::uuid as ref_id, t.date, a.name as account_name, p.name as payee_name, t.bank_payee_raw,
       t.amount, t.amount_budget, null::text as detail,
       t.account_id, t.category_id, c.name as category_name, t.approved, t.version, a.on_budget, t.transfer_id,
       t.source_ref ->> 'rule' as rule,
       t.payee_id, null::uuid as other_payee_id, null::numeric as similarity,
       (t.source_ref ->> 'confidence')::numeric as confidence, t.source_ref -> 'suggestions' as suggestions,
       coalesce(t.bank_status = 'pending', false) as pending,
       case when t.needs_review = 'possible_match' then (
         select jsonb_build_object('id', m.id, 'date', m.date, 'amount', m.amount, 'payee_name', mp.name,
                                   'memo', m.memo, 'category_name', mc.name)
         from public.transactions m
         left join public.payees mp on mp.id = m.payee_id
         left join public.categories mc on mc.id = m.category_id
         where m.id = (t.source_ref ->> 'match_of')::uuid and m.deleted_at is null
           and m.bank_status is null and m.cleared <> 'reconciled') end as match
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and not t.approved
union all
select bl.budget_id, bl.budget_name, 'uncategorised', bl.transaction_id, bl.line_id, null, bl.date, bl.account_name,
       bl.payee_name, bl.bank_payee_raw, bl.amount, bl.amount_budget, null,
       bl.account_id, bl.category_id, bl.category_name, bl.approved, ut.version, bl.on_budget, bl.transfer_id,
       ut.source_ref ->> 'rule',
       ut.payee_id, null, null,
       case when bl.line_id is null then (ut.source_ref ->> 'confidence')::numeric end,
       case when bl.line_id is null then ut.source_ref -> 'suggestions' end,
       coalesce(ut.bank_status = 'pending', false),
       case when ut.needs_review = 'possible_match' then (
         select jsonb_build_object('id', m.id, 'date', m.date, 'amount', m.amount, 'payee_name', mp.name,
                                   'memo', m.memo, 'category_name', mc.name)
         from public.transactions m
         left join public.payees mp on mp.id = m.payee_id
         left join public.categories mc on mc.id = m.category_id
         where m.id = (ut.source_ref ->> 'match_of')::uuid and m.deleted_at is null
           and m.bank_status is null and m.cleared <> 'reconciled') end
from public.v_budget_lines bl
join public.transactions ut on ut.id = bl.transaction_id
where bl.role = 'uncategorised'
union all
select t.budget_id, b.name, 'needs_review', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, t.needs_review,
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule',
       t.payee_id, null, null,
       (t.source_ref ->> 'confidence')::numeric, t.source_ref -> 'suggestions',
       coalesce(t.bank_status = 'pending', false),
       case when t.needs_review = 'possible_match' then (
         select jsonb_build_object('id', m.id, 'date', m.date, 'amount', m.amount, 'payee_name', mp.name,
                                   'memo', m.memo, 'category_name', mc.name)
         from public.transactions m
         left join public.payees mp on mp.id = m.payee_id
         left join public.categories mc on mc.id = m.category_id
         where m.id = (t.source_ref ->> 'match_of')::uuid and m.deleted_at is null
           and m.bank_status is null and m.cleared <> 'reconciled') end
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.needs_review is not null
union all
select t.budget_id, b.name, 'pending_stale', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, 'not seen since ' || to_char(t.last_seen_at, 'YYYY-MM-DD'),
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule',
       t.payee_id, null, null,
       (t.source_ref ->> 'confidence')::numeric, t.source_ref -> 'suggestions',
       coalesce(t.bank_status = 'pending', false),
       case when t.needs_review = 'possible_match' then (
         select jsonb_build_object('id', m.id, 'date', m.date, 'amount', m.amount, 'payee_name', mp.name,
                                   'memo', m.memo, 'category_name', mc.name)
         from public.transactions m
         left join public.payees mp on mp.id = m.payee_id
         left join public.categories mc on mc.id = m.category_id
         where m.id = (t.source_ref ->> 'match_of')::uuid and m.deleted_at is null
           and m.bank_status is null and m.cleared <> 'reconciled') end
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.bank_status = 'pending'
  and case when coalesce(t.source_ref #>> '{matched,source}', t.import_source::text) = 'enable_banking'
           then t.pending_missed_at >= coalesce(t.last_seen_at, t.created_at) + interval '7 days'
           else t.last_seen_at < now() - interval '7 days' end
union all
select coalesce(ib.budget_id, ma.budget_id), mb.name, 'held_row', null, null, r.id,
       coalesce(r.booking_date, r.transaction_date, r.value_date), ma.name, null, r.payee_raw,
       r.amount, null, r.held_reason,
       ma.id, null, null, null, null, ma.on_budget, null, null,
       null, null, null, null, null, null, null
from public.bank_rows r
left join public.import_batches ib on ib.id = r.import_batch_id
left join public.bank_accounts ba on ba.id = r.bank_account_id
left join public.accounts ma on ma.id = coalesce(ib.account_id, ba.account_id)
left join public.budgets mb on mb.id = coalesce(ib.budget_id, ma.budget_id)
where r.transaction_id is null and r.held_reason is not null and r.held_reason not in ('preview', 'dismissed')
union all
select null, null, 'unmapped_bank_account', null, null, ba.id, null, ba.name, null, null, null, null,
       coalesce(ba.iban_masked, ba.identification_hash),
       null, null, null, null, null, null, null, null,
       null, null, null, null, null, null, null
from public.bank_accounts ba
where ba.account_id is null
union all
select al.budget_id, ab.name, 'alert', null, null, al.id, al.created_at::date, null, null, null, null, null,
       al.kind || ': ' || al.message,
       null, null, null, null, null, null, null, null,
       null, null, null, null, null, null, null
from public.alerts al
left join public.budgets ab on ab.id = al.budget_id
where al.resolved_at is null
union all
select pm.budget_id, pb.name, 'payee_merge', null, null, pm.id, (pm.created_at at time zone 'Europe/Dublin')::date,
       null, fp.name, null, null, null, ip.name,
       null, null, null, null, null, null, null, null,
       pm.payee_id, pm.into_payee_id, pm.similarity, null, null, null, null
from public.payee_merges pm
join public.payees fp on fp.id = pm.payee_id
join public.payees ip on ip.id = pm.into_payee_id
left join public.budgets pb on pb.id = pm.budget_id
where pm.status = 'open';
comment on view public.v_review is
  'The review list (bank-sync.md §12): unapproved, uncategorised, needs_review (transfer_ambiguous: pick the partner from transfer_candidates(); possible_duplicate: resolve_possible_duplicate()), stale pending rows (bank rows: missed for 7 days by fetches that covered their date; CSV rows: not in an upload for 7 days; dismiss_pending()), held bank rows (before_opening: resolve_held_row(); dismissed ones leave the list), unmapped bank accounts (budget_id null), open alerts and look-alike payees (payee_merge: payee_name into detail, payee_id into other_payee_id, similarity; merge_payees() or keep_payees_apart()). A transaction can appear under several items. category_name is the suggested category and rule says why (a payee rule, the learned default, or a history signal: refund, amount_band, history, mcc, with confidence); suggestions holds the top two [{category_id, confidence}] when history could not decide (bank-sync.md §6 "Categories from history"); version is what update_transaction and delete_transaction compare; payee_id is the row''s payee. Since 2026-10-26 (bank-sync.md §4 "Rows the app wrote meet the bank''s"): pending says the row is a pending one (dismiss_pending() takes any), possible_match is a needs_review flag answered by resolve_possible_match(), and match is the typed or scheduled row it may be {id, date, amount, payee_name, memo, category_name}, null once that row is gone, met another bank payment or reconciled; a typed row a bank pending row joined goes stale as the feed''s rows do.';


-- 5. The review list's answers ---------------------------------------------------------------------------

-- Any pending row, stale or not ("Remove"); a pending row that was typed or scheduled gets the
-- person's row back and only the bank's part goes. The kept key stops the bank bringing it back.
create or replace function public.dismiss_pending(p_txn uuid, p_version int) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_new uuid;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.version, x.bank_status, x.transfer_id, x.is_split, x.source_ref ? 'matched' as met into t
  from public.transactions x
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update of x;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(t.budget_id);
  if t.bank_status is distinct from 'pending' then
    raise exception 'only a pending bank row can be dismissed as reverted' using errcode = '22023';
  end if;
  if t.transfer_id is not null or t.is_split then
    raise exception 'unlink the transfer or undo the split in the register first' using errcode = '22023';
  end if;
  if p_version is distinct from t.version then
    raise exception 'this transaction changed since it was read (version % now, % read)', t.version, p_version
      using errcode = 'EE409', hint = 'Reload the review list and try again.';
  end if;
  if t.met then
    v_new := private.unmatch_row(t.id);
    update public.transactions x
    set deleted_at = pg_catalog.now(),
        source_ref = coalesce(x.source_ref, '{}') || jsonb_build_object('reverted', 'dismissed on the review list')
    where x.id = v_new;
  else
    update public.transactions x
    set deleted_at = pg_catalog.now(), needs_review = null,
        source_ref = coalesce(x.source_ref, '{}') || jsonb_build_object('reverted', 'dismissed on the review list')
    where x.id = t.id;
  end if;
  perform private.sync_alerts(array['pending_stale'], t.budget_id);
  return 1;
end $$;
comment on function public.dismiss_pending(uuid, int) is
  'Soft-deletes a pending row from the review list ("Remove", bank-sync.md §4 step 4 and "Rows the app wrote meet the bank''s"), stale or not, with the version the client read (EE409 when stale); its pending key stays, so the bank cannot bring it back, and a payment that books later arrives as a new row. A pending row that was typed or scheduled (source_ref.matched) gets the person''s row back as unmatch_transaction() does and only the bank''s part goes. Transfer sides and splits are refused.';

-- "Same payment?" on a bank or CSV row with needs_review = 'possible_match' (p_txn is that row).
create function public.resolve_possible_match(p_txn uuid, p_same boolean, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  b public.transactions;
  m public.transactions;
begin
  perform private.require_user();
  if p_same is null then
    raise exception 'p_same is required: true for the same payment, false for a separate one' using errcode = '22004';
  end if;
  select x.id, x.budget_id, x.version, x.needs_review, x.source_ref ->> 'match_of' as match_of, a.closed_at into t
  from public.transactions x
  join public.accounts a on a.id = x.account_id
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update of x;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(t.budget_id);
  if p_version is distinct from t.version then
    raise exception 'this transaction changed since it was read (version % now, % read)', t.version, p_version
      using errcode = 'EE409', hint = 'Reload the review list and try again.';
  end if;
  if t.needs_review is distinct from 'possible_match' then
    raise exception 'this row has no "same payment?" question open' using errcode = '22023';
  end if;
  if not p_same then
    -- the person's row keeps the bank row's keys apart, so no later fetch joins the two
    select * into b from public.transactions x where x.id = t.id;
    update public.transactions x
    set source_ref = coalesce(x.source_ref, '{}')
                     || jsonb_build_object('kept_apart', coalesce(x.source_ref -> 'kept_apart', '[]') || private.bank_keys(b))
    where x.id = nullif(t.match_of, '')::uuid and x.budget_id = t.budget_id;
    update public.transactions x set needs_review = null, source_ref = x.source_ref - 'match_of' where x.id = t.id;
    return jsonb_build_object('id', t.id, 'version', (select x.version from public.transactions x where x.id = t.id));
  end if;
  if t.closed_at is not null then
    raise exception 'a closed account''s balance cannot change' using errcode = '22023';
  end if;
  select * into m from public.transactions x where x.id = nullif(t.match_of, '')::uuid for update;
  if m.id is null or m.budget_id <> t.budget_id or not private.is_app_made(m, null) then
    raise exception 'the row you entered is gone or already met another bank payment; answer "Separate payment"'
      using errcode = '22023';
  end if;
  if m.cleared = 'reconciled' then
    raise exception 'the row you entered is reconciled, so it stays as it is; answer "Separate payment"'
      using errcode = '22023';
  end if;
  perform private.join_bank_row(t.id, m.id, 'same_payment');
  return jsonb_build_object('id', m.id, 'version', (select x.version from public.transactions x where x.id = m.id));
end $$;
comment on function public.resolve_possible_match(uuid, boolean, int) is
  'Answers a bank or CSV row''s possible_match (bank-sync.md §4 "Rows the app wrote meet the bank''s"), with the version the client read (EE409 when stale). Same payment: the typed or scheduled row in source_ref.match_of takes the bank row''s amount, date, status, keys and bank fields and keeps its payee, category, memo and approval (a category the bank row had fills an uncategorised one); the bank row is soft-deleted with source_ref.joined_into; refused when that row is gone, met another bank payment or is reconciled, when the bank row is a transfer or split, and in a closed account. Separate payment: the flag clears and the typed row keeps the bank row''s keys apart (source_ref.kept_apart), so no later fetch joins the two. Returns {id, version} of the row that stays. Members, the app only.';

-- "Not the same payment" on a row a bank or CSV row joined.
create function public.unmatch_transaction(p_txn uuid, p_version int) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_new uuid;
begin
  perform private.require_user();
  select x.id, x.budget_id, x.version, x.source_ref ? 'matched' as met, a.closed_at into t
  from public.transactions x
  join public.accounts a on a.id = x.account_id
  where x.id = p_txn and x.deleted_at is null and x.budget_id in (select private.my_budget_ids())
  for update of x;
  if not found then
    raise exception 'no live transaction % in your budgets', p_txn using errcode = 'P0002';
  end if;
  perform private.require_member(t.budget_id);
  if p_version is distinct from t.version then
    raise exception 'this transaction changed since it was read (version % now, % read)', t.version, p_version
      using errcode = 'EE409', hint = 'Reload and try again.';
  end if;
  if not t.met then
    raise exception 'no bank payment joined this row' using errcode = '22023';
  end if;
  if t.closed_at is not null then
    raise exception 'a closed account''s balance cannot change' using errcode = '22023';
  end if;
  v_new := private.unmatch_row(t.id);
  return jsonb_build_object('id', t.id, 'version', (select x.version from public.transactions x where x.id = t.id),
                            'new_id', v_new);
end $$;
comment on function public.unmatch_transaction(uuid, int) is
  '"Not the same payment" (bank-sync.md §4 "Rows the app wrote meet the bank''s") on a row a bank or CSV row joined (source_ref.matched), not reconciled, not in a closed account, with the version the client read (EE409 when stale): the row gets back its amount, date and cleared state, loses the bank''s status, keys and fields and keeps them apart (source_ref.kept_apart); a new unapproved row takes the bank''s part (the amount the bank sent) with the payee and category the rules give it. Returns {id, version, new_id}. Members, the app only.';

-- A typed or scheduled transfer side the bank's payment joined (source_ref.matched) is confirmed:
-- ending or deleting the transfer keeps it (budget-rules.md §5 "Ending a transfer").
create or replace function private.confirmed_by_import(p_bank_reference text, p_source_id text, p_source_ref jsonb,
                                                       p_import_source public.import_source)
returns boolean
language sql immutable set search_path = '' as $$
  select p_bank_reference is not null
      or coalesce(p_import_source in ('enable_banking', 'csv'), false)  -- a bank or CSV row, pending ones too
      or coalesce(p_source_id, '') like 'csv:%' or coalesce(p_source_ref ? 'csv_id', false)  -- claimed by a CSV
      or coalesce(p_source_ref ->> 'import_id', '') <> ''          -- YNAB had it from the bank
      or coalesce(p_source_ref ? 'matched', false)                 -- a bank or CSV row joined it
$$;

comment on function private.is_app_made(public.transactions, text[]) is
  'A row the app wrote that the bank has not met (bank-sync.md §4 "Rows the app wrote meet the bank''s"): typed or scheduled, kind normal, no bank status, reference, pending key or CSV id, not kept apart from p_keys.';
comment on function private.app_made_twin(uuid, bigint, date, date, text, text[], uuid[], uuid) is
  'The app-made row of exactly p_amount within 7 days of p_day or p_day2 that a bank or CSV row meets (same normalised payee first, then the closest date, a plain row before a split, the oldest), locked; null when none.';
comment on function private.near_app_made(uuid, bigint, date, date, uuid, text, text[], uuid[], uuid) is
  'The app-made plain row a new bank or CSV row may be: same direction, another amount at most €2 or 10% away, within 7 days, the same payee; null when none.';
comment on function private.matched_record(public.transactions, bigint, text, uuid, text) is
  'source_ref.matched for a claim of a row the app wrote: amount, amount_budget, overridden, date, cleared, source_id as the person had it, bank_amount, source, batch, how and when; a row met before keeps its first record with the new bank amount.';
comment on function private.bank_extras(jsonb) is
  'The bank''s part of a row''s source_ref: raw, pending_ref, pending_key, csv_id, mcc.';
comment on function private.bank_keys(public.transactions) is
  'The keys a bank or CSV row carries, as source_ref.kept_apart records them: bank_reference, pending_key, source_id, csv_id and ''ref:'' with the entry_reference.';
comment on function private.join_bank_row(uuid, uuid, text) is
  'An app-made row takes a bank or CSV row''s place ("Same payment", a pending amount''s re-check, the booking of a pending row the bank made); a split, transfer side or reconciled row keeps its amount and is flagged bank_amount_changed; the bank row gives up its keys and is soft-deleted with source_ref.joined_into.';
comment on function private.unmatch_row(uuid) is
  '"Not the same payment": the row gets back what source_ref.matched recorded and keeps the bank''s keys apart; a new unapproved row takes the bank''s part. Returns its id.';

-- 6. Data: the pending rows' references, and a pair already in the register --------------------------------

-- the pending bank rows' references, from their stored raw row; a reference two pending rows of
-- one batch carry is used by neither, as the import does
update public.transactions x
set source_ref = x.source_ref || jsonb_build_object('pending_ref', btrim(x.source_ref #>> '{raw,entry_reference}'))
where x.deleted_at is null and x.bank_status = 'pending' and x.import_source = 'enable_banking'
  and nullif(btrim(x.source_ref #>> '{raw,entry_reference}'), '') is not null and not x.source_ref ? 'pending_ref'
  and not exists (select 1 from public.transactions z
                  where z.account_id = x.account_id and z.import_batch_id = x.import_batch_id and z.id <> x.id
                    and z.bank_status = 'pending' and z.import_source = 'enable_banking'
                    and btrim(z.source_ref #>> '{raw,entry_reference}') = btrim(x.source_ref #>> '{raw,entry_reference}'));

-- a pending bank row whose reference a booked row carries, or a newer pending row of another batch
-- with the same payee, is an older state of that payment (the same direction, bank dates within 7
-- days, as the import's checks): soft-deleted as superseded. The row that stays (the booked one,
-- else the newest) takes the person's category, memo and approval where it has none.
with s as (
  select x.id, x.category_id, x.memo, x.approved, k.id as keep_id
  from public.transactions x
  cross join lateral (
    select y.id from public.transactions y
    where y.account_id = x.account_id and y.deleted_at is null and y.id <> x.id
      and sign(y.amount) = sign(x.amount) and y.bank_date between x.bank_date - 7 and x.bank_date + 7
      and ((y.bank_status = 'pending' and y.source_ref ->> 'pending_ref' = x.source_ref ->> 'pending_ref'
            and y.import_batch_id is distinct from x.import_batch_id and (y.created_at, y.id) > (x.created_at, x.id)
            and lower(coalesce(public.normalise_payee(y.bank_payee_raw), ''))
                = lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')))
           or (y.bank_status = 'booked' and y.bank_reference like 'eb:%'
               and y.bank_reference = 'eb:' || split_part(y.bank_reference, ':', 2) || ':' || (x.source_ref ->> 'pending_ref')))
    order by y.bank_status = 'booked' desc, y.created_at desc, y.id desc
    limit 1) k
  where x.deleted_at is null and x.bank_status = 'pending' and x.import_source = 'enable_banking'
    and x.transfer_id is null and not x.is_split and x.source_ref ? 'pending_ref'
), kept as (
  update public.transactions y
  set category_id = case when y.is_split or y.transfer_id is not null then y.category_id
                         else coalesce(y.category_id, s.category_id) end,
      memo = coalesce(y.memo, s.memo), approved = y.approved or s.approved
  from s where y.id = s.keep_id
  returning y.id
)
update public.transactions x
set deleted_at = pg_catalog.now(), needs_review = null,
    source_ref = x.source_ref || jsonb_build_object('reverted', 'superseded')
from s where x.id = s.id;

-- 7. Grants ------------------------------------------------------------------------------------------------

revoke all on function private.is_app_made(public.transactions, text[]),
  private.app_made_twin(uuid, bigint, date, date, text, text[], uuid[], uuid),
  private.near_app_made(uuid, bigint, date, date, uuid, text, text[], uuid[], uuid),
  private.matched_record(public.transactions, bigint, text, uuid, text), private.bank_extras(jsonb),
  private.bank_keys(public.transactions),
  private.join_bank_row(uuid, uuid, text), private.unmatch_row(uuid) from public;
revoke all on function public.resolve_possible_match(uuid, boolean, int), public.unmatch_transaction(uuid, int)
  from public, anon;
grant execute on function public.resolve_possible_match(uuid, boolean, int), public.unmatch_transaction(uuid, int)
  to authenticated;
