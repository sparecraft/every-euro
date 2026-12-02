-- import_rows() and apply_rules() with categories from history (docs/bank-sync.md §4 step 5, §6
-- "Categories from history (2026-10-24)"; data-model.md §4 rows import_rows and apply_rules).
-- Migration 20261024100200's import_rows and 20261022070000's apply_rules with:
--
-- * merchant_category_code: a bank row may carry the 4 digits Enable Banking sends
--   (supabase/functions/_shared/eb-rows.ts); anything else is refused. A new row keeps it in
--   source_ref.mcc; a held row keeps it in bank_rows.payload with the rest of the row.
-- * the layer below a person's rules (migration 20261024110000's payee_rules): a new on-budget row
--   no rule categorised takes the refund, amount band, history or merchant code signal, approved
--   as its thresholds say. source_ref.rule names the signal (refund, amount_band, history, mcc)
--   with source_ref.confidence and source_ref.runner_up; a row history could not decide carries
--   source_ref.suggestions, the top two {category_id, confidence}. The result counts suggested.
-- * apply_rules(): the same layer for the waiting rows it re-runs (an uncategorised row takes a
--   suggestion as an import would; a categorised one is approved when its history now says so);
--   writing a new reason drops the old confidence, runner_up and suggestions.
-- * private.bank_of_account(account): the bank of an account's feed, as import_rows computed it.

create function private.bank_of_account(p_account uuid) returns text
language sql stable security definer set search_path = '' as $$
  select private.bank_of(c.aspsp_name) from public.bank_accounts ba
  join public.bank_connections c on c.id = ba.connection_id
  where ba.account_id = p_account and private.bank_of(c.aspsp_name) is not null
  order by c.created_at desc, c.id limit 1 $$;
comment on function private.bank_of_account(uuid) is
  'The bank (revolut, ptsb, aib, boi) of the feed linked to an account, or null: the source its payee text is cleaned for (bank-sync.md §5 "Payee identity").';
revoke all on function private.bank_of_account(uuid) from public;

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
  select a.id, a.on_budget, a.currency, a.opened_on, a.closed_at, b.currency as budget_currency into acct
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
               nullif(e ->> 'merchant_category_code', '') as mcc
        from jsonb_array_elements(v_rows) with ordinality as j(e, n)
      )
      select x.*,
             row_number() over (partition by x.status, x.day, x.amount, x.payee_tag, x.fee order by x.n) as occ,
             row_number() over (partition by x.status, coalesce(x.tday, x.day), x.amount, x.payee_norm order by x.n) as occ_pending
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
      v_held_reason := null;
      v_id := null;
      v_dup_of := null;

      -- reverted: the pending twin goes (Revolut REVERTED, bank-sync.md §4 CSV rows)
      if r.status = 'reverted' then
        select x.id, x.transfer_id into t from public.transactions x
        where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
          and left(x.pending_key, length(v_prefix)) = v_prefix and x.id <> all(v_claimed)
          and x.import_batch_id is distinct from p_batch
        order by x.created_at, x.id limit 1
        for update;
        if found then
          if t.transfer_id is null then
            update public.transactions set deleted_at = pg_catalog.now() where id = t.id;
          else
            update public.transactions set needs_review = 'bank_reverted' where id = t.id;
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
                                    then 'bank_amount_changed' else x.needs_review end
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
        if r.status = 'booked' and v_source <> 'manual' then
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
              and (x.bank_date between r.day - 1 and r.day + 1 or x.date between r.day - 1 and r.day + 1)
              and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
              and case when v_source = 'csv'
                       then coalesce(x.source_id, '') not like 'csv:%' and x.source_ref ->> 'csv_id' is null
                       else x.bank_reference is null
                            and (x.import_source in ('manual', 'scheduled', 'ynab', 'csv') or x.source_id like 'csv:%') end
            order by (lower(coalesce(public.normalise_payee(x.bank_payee_raw), p.name, '')) = lower(v_payee_norm)
                      and v_payee_norm <> '') desc,
                     least(abs(coalesce(x.bank_date, x.date) - r.day), abs(x.date - r.day)), x.is_split, x.created_at, x.id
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
            update public.transactions x
            set bank_status = 'booked', bank_date = r.day,
                date = case when x.transfer_id is not null or x.is_split or x.cleared = 'reconciled' then x.date
                            else r.day end,
                cleared = case when x.cleared = 'reconciled' then x.cleared else 'cleared' end,
                pending_key = null,
                amount = case when x.transfer_id is null and not x.is_split then r.amount else x.amount end,
                amount_budget_overridden = case when x.transfer_id is null and not x.is_split and x.amount <> r.amount
                                                then false else x.amount_budget_overridden end,
                bank_reference = coalesce(x.bank_reference, v_ref),
                source_id = coalesce(x.source_id, v_sid),
                source_ref = nullif(coalesce(x.source_ref, '{}')
                                    || case when v_sid is not null and x.source_id is not null and x.source_id <> v_sid
                                            then jsonb_build_object('csv_id', v_sid) else '{}' end
                                    || case when x.pending_key is not null
                                            then jsonb_build_object('pending_key', x.pending_key) else '{}' end
                                    || case when jsonb_typeof(r.e -> 'raw') = 'object'
                                            then jsonb_build_object('raw', r.e -> 'raw') else '{}' end,
                                    '{}'::jsonb),
                bank_payee_raw = coalesce(r.payee_raw, x.bank_payee_raw),
                bank_memo = coalesce(r.memo, x.bank_memo),
                counterparty_key = coalesce(x.counterparty_key, r.counterparty_key),
                last_seen_at = pg_catalog.now()
            where x.id = v_twin;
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

        if v_dup_of is not null then
          v_claimed := v_claimed || v_dup_of;
          update public.transactions set needs_review = 'possible_duplicate' where id = v_dup_of and needs_review is null;
          v_held_reason := 'possible_duplicate';
          n_possible := n_possible + 1;
        elsif r.day < acct.opened_on and not coalesce(r.e ->> 'allow_before_opening' = 'true', false) then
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
      insert into public.transactions (budget_id, account_id, date, bank_date, payee_id, amount, amount_budget,
                                       category_id, cleared, approved, bank_memo, bank_payee_raw, bank_status,
                                       import_source, bank_reference, source_id, pending_key, last_seen_at,
                                       source_ref, import_batch_id, counterparty_key)
      values (v_budget, v_account, r.day, r.day, v_rules.payee, r.amount, null, v_rules.category,
              case when r.status = 'pending' then 'uncleared' else 'cleared' end::public.cleared_state,
              v_rules.approve, r.memo, r.payee_raw, r.status::public.bank_status, v_source, v_ref, v_sid, v_pkey,
              pg_catalog.now(),
              jsonb_strip_nulls(jsonb_build_object('line', r.line, 'rule', v_rules.rule, 'payee_match', v_rules.payee_match,
                                                   'confidence', v_rules.confidence, 'runner_up', v_rules.runner_up,
                                                   'suggestions', v_rules.suggestions, 'mcc', r.mcc))
                || case when jsonb_typeof(r.e -> 'raw') = 'object' then jsonb_build_object('raw', r.e -> 'raw') else '{}' end,
              p_batch, r.counterparty_key)
      returning id into v_id;
      n_new := n_new + 1;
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
      elsif cardinality(v_cands) > 0 then
        update public.transactions set needs_review = 'transfer_ambiguous' where id = t.id;
        n_ambiguous := n_ambiguous + 1;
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
      'suggested', n_suggested,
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
  'The import pipeline (bank-sync.md §4–§7) for one batch of normalised rows: held, exact id, pending and unlinked twins (an unlinked twin is a manual, scheduled, migrated or CSV row), insert, payee rules and payee identity (counterparty_key, name keys, similar payees: §5), auto-categorisation (a person''s rules, then refund, amount band, payee history, the learned default and the merchant category code: §6), transfer matching. A split parent is claimed by its total (steps 2 and 3; step 2 exactly) and keeps its lines, approval and date; a row of amount 0 is skipped; a row whose key was dismissed from the review list counts as a duplicate; allow_before_opening on a row passes step 0 (resolve_held_row). Enable Banking batches: booked rows carry eb: references, pending rows none; ±3% on pending claims (not splits, not reconciled ones, nearest amount first) when the row shows another original currency; the raw bank row is kept in source_ref.raw and its merchant_category_code in source_ref.mcc; PTSB possible duplicates wait in bank_rows (possible_duplicate); with pending_window the batch is a fetch''s whole pending list and the account''s unlisted pending rows count a miss (step 4). duplicate_lines lists the lines already in the register (duplicate and matched); suggested counts the new rows a history signal categorised. p_commit = false reports exactly what a commit would do and writes nothing. Security definer: a member of the batch''s budget, or the service role with app.job.';

-- apply_rules ------------------------------------------------------------------------------------------

-- Re-run §5–§6 over the budget's unapproved imported rows (those with a raw bank payee; split
-- parents and system rows excepted). An alias sets the payee, its category and approval; with no
-- alias the row keeps its payee and category, an uncategorised row takes what the history signals
-- (or, without history, the learned default or the merchant code) give it, and a categorised one is
-- approved when its history now backs its category at ≥ 0.9. A row it approves is marked
-- auto_approved; an alias counts a hit for each row it changed. Returns the number of rows changed.
create or replace function public.apply_rules(p_budget uuid) returns int
language plpgsql security definer set search_path = '' as $$
declare
  t record;
  r record;
  v_count int := 0;
  v_hits uuid[] := '{}';
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
begin
  perform private.require_user();
  perform private.require_member(p_budget);
  for t in
    select x.id, x.payee_id, x.category_id, x.amount, x.amount_budget, x.date, x.account_id, x.bank_payee_raw,
           x.transfer_id, a.on_budget,
           coalesce(x.source_ref ->> 'mcc', x.source_ref #>> '{raw,merchant_category_code}') as mcc
    from public.transactions x join public.accounts a on a.id = x.account_id
    where x.budget_id = p_budget and x.deleted_at is null and not x.approved and not x.is_split
      and x.kind = 'normal' and x.bank_payee_raw is not null
    order by x.date, x.created_at, x.id
    for update of x
  loop
    select * into r from private.payee_rules(
      p_budget, t.bank_payee_raw,
      t.on_budget and not (t.transfer_id is not null
                           and exists (select 1 from private.transfer_partner(t.transfer_id, t.id) p where p.on_budget)),
      t.on_budget, t.amount_budget, null, t.payee_id, t.category_id, null, null,
      t.account_id, t.amount, t.date, case when t.mcc ~ '^[0-9]{4}$' then t.mcc end);
    if (r.payee, r.category, r.approve) is distinct from (t.payee_id, t.category_id, false) then
      if r.matched_alias is not null then
        v_hits := v_hits || r.matched_alias;
      end if;
      update public.transactions x
      set payee_id = r.payee, category_id = r.category, approved = r.approve,
          source_ref = case when r.rule is null and not r.approve then x.source_ref
                            else coalesce(x.source_ref, '{}')
                                 - case when r.rule is null then '{}'::text[]
                                        else array['confidence', 'runner_up', 'suggestions'] end
                                 || jsonb_strip_nulls(jsonb_build_object('rule', r.rule, 'confidence', r.confidence,
                                                                         'runner_up', r.runner_up))
                                 || case when r.approve then jsonb_build_object('auto_approved', v_today) else '{}'::jsonb end
                       end
      where x.id = t.id;
      v_count := v_count + 1;
    end if;
  end loop;
  update public.payee_aliases a set hits = a.hits + h.n
  from (select x as id, count(*)::int as n from unnest(v_hits) x group by x) h
  where a.id = h.id;
  return v_count;
end $$;
comment on function public.apply_rules(uuid) is
  'Re-runs payee clean-up and auto-categorisation (bank-sync.md §5–§6) over the budget''s unapproved imported rows: aliases set payee, category and approval; otherwise an uncategorised row takes what its history suggests (refund, amount band, history; without history the learned default, never Inflow: Ready to Assign, or the merchant category code), and a categorised row is approved when its history backs it at ≥ 0.9. A row it approves gets source_ref.auto_approved (the date). Returns the rows changed.';
