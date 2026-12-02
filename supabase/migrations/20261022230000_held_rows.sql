-- Migrated history and held rows (docs/bank-sync.md §4 "Migrated history and held rows", §12;
-- data-model.md §3 bank_rows, §4). Written after the first real pull against migrated YNAB
-- history left booked rows held before_opening.
--
-- * import_rows(): steps 2 and 3 treat a split parent as one row of its total (step 2 by the
--   exact total only); a claimed split keeps its lines, approval and date. Step 3 prefers a plain
--   row to a split at the same distance. The window stays ±1 day. A row of amount 0 is skipped.
--   A row whose key the person dismissed (bank_rows held_reason 'dismissed') counts as a
--   duplicate. A row with allow_before_opening passes step 0 (resolve_held_row's import).
--   Otherwise the function is 20261022120000's.
-- * private.alert_conditions() and v_review leave dismissed rows out (held_rows alert, review
--   list). Otherwise as 20261022050000 and 20261022050100.
-- * retry_held_rows(p_account): the account's before_opening rows dated before its opening date
--   go through import_rows() again; step 0 still holds them, so a re-try never inserts.
-- * resolve_held_row(p_row, p_import): the review list's "Already in the budget" (dismissed) and
--   "Import as new" for one before_opening row; members only, not Claude's.

-- 1. import_rows ------------------------------------------------------------------------------------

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

  -- every row must be a normalised row
  select x.n, x.e into bad from jsonb_array_elements(v_rows) with ordinality x(e, n)
  where not (jsonb_typeof(x.e) = 'object'
             and coalesce(x.e ->> 'date', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
             and jsonb_typeof(x.e -> 'amount') = 'number' and (x.e ->> 'amount') ~ '^-?[0-9]{1,15}$'
             and coalesce(x.e ->> 'status', 'booked') in ('booked', 'pending', 'reverted')
             and (x.e ->> 'transaction_date' is null or x.e ->> 'transaction_date' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'))
  limit 1;
  if found then
    raise exception 'row % is not a normalised row (date YYYY-MM-DD, amount in whole cents, status booked, pending or reverted)',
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
               upper(nullif(btrim(e ->> 'original_currency'), '')) as orig_ccy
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
                            and (x.import_source in ('manual', 'ynab', 'csv') or x.source_id like 'csv:%') end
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
      select * into v_rules from private.payee_rules(v_budget, r.payee_raw, acct.on_budget, acct.on_budget,
                                                     v_amount_budget, p_batch);
      insert into public.transactions (budget_id, account_id, date, bank_date, payee_id, amount, amount_budget,
                                       category_id, cleared, approved, bank_memo, bank_payee_raw, bank_status,
                                       import_source, bank_reference, source_id, pending_key, last_seen_at,
                                       source_ref, import_batch_id)
      values (v_budget, v_account, r.day, r.day, v_rules.payee, r.amount, null, v_rules.category,
              case when r.status = 'pending' then 'uncleared' else 'cleared' end::public.cleared_state,
              v_rules.approve, r.memo, r.payee_raw, r.status::public.bank_status, v_source, v_ref, v_sid, v_pkey,
              pg_catalog.now(),
              jsonb_strip_nulls(jsonb_build_object('line', r.line, 'rule', v_rules.rule))
                || case when jsonb_typeof(r.e -> 'raw') = 'object' then jsonb_build_object('raw', r.e -> 'raw') else '{}' end,
              p_batch)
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
  'The import pipeline (bank-sync.md §4–§7) for one batch of normalised rows: held, exact id, pending and unlinked twins, insert, payee rules, auto-categorisation, transfer matching. A split parent is claimed by its total (steps 2 and 3; step 2 exactly) and keeps its lines, approval and date; a row of amount 0 is skipped; a row whose key was dismissed from the review list counts as a duplicate; allow_before_opening on a row passes step 0 (resolve_held_row). Enable Banking batches: booked rows carry eb: references, pending rows none; ±3% on pending claims (not splits, not reconciled ones, nearest amount first) when the row shows another original currency; the raw bank row is kept in source_ref.raw; PTSB possible duplicates wait in bank_rows (possible_duplicate); with pending_window the batch is a fetch''s whole pending list and the account''s unlisted pending rows count a miss (step 4). duplicate_lines lists the lines already in the register (duplicate and matched). p_commit = false reports exactly what a commit would do and writes nothing. Security definer: a member of the batch''s budget, or the service role with app.job.';

-- 2. Dismissed rows leave the held_rows alert and the review list ------------------------------------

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
                        and case when t.import_source = 'enable_banking'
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

create or replace view public.v_review with (security_invoker = true) as
select t.budget_id, b.name as budget_name, 'unapproved'::text as item, t.id as transaction_id, null::uuid as line_id,
       null::uuid as ref_id, t.date, a.name as account_name, p.name as payee_name, t.bank_payee_raw,
       t.amount, t.amount_budget, null::text as detail,
       t.account_id, t.category_id, c.name as category_name, t.approved, t.version, a.on_budget, t.transfer_id,
       t.source_ref ->> 'rule' as rule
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
       ut.source_ref ->> 'rule'
from public.v_budget_lines bl
join public.transactions ut on ut.id = bl.transaction_id
where bl.role = 'uncategorised'
union all
select t.budget_id, b.name, 'needs_review', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, t.needs_review,
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule'
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.needs_review is not null
union all
select t.budget_id, b.name, 'pending_stale', t.id, null, null, t.date, a.name, p.name, t.bank_payee_raw,
       t.amount, t.amount_budget, 'not seen since ' || to_char(t.last_seen_at, 'YYYY-MM-DD'),
       t.account_id, t.category_id, c.name, t.approved, t.version, a.on_budget, t.transfer_id, t.source_ref ->> 'rule'
from public.transactions t
join public.accounts a on a.id = t.account_id
left join public.budgets b on b.id = t.budget_id
left join public.payees p on p.id = t.payee_id
left join public.categories c on c.id = t.category_id
where t.deleted_at is null and t.bank_status = 'pending'
  and case when t.import_source = 'enable_banking'
           then t.pending_missed_at >= coalesce(t.last_seen_at, t.created_at) + interval '7 days'
           else t.last_seen_at < now() - interval '7 days' end
union all
select coalesce(ib.budget_id, ma.budget_id), mb.name, 'held_row', null, null, r.id,
       coalesce(r.booking_date, r.transaction_date, r.value_date), ma.name, null, r.payee_raw,
       r.amount, null, r.held_reason,
       ma.id, null, null, null, null, ma.on_budget, null, null
from public.bank_rows r
left join public.import_batches ib on ib.id = r.import_batch_id
left join public.bank_accounts ba on ba.id = r.bank_account_id
left join public.accounts ma on ma.id = coalesce(ib.account_id, ba.account_id)
left join public.budgets mb on mb.id = coalesce(ib.budget_id, ma.budget_id)
where r.transaction_id is null and r.held_reason is not null and r.held_reason not in ('preview', 'dismissed')
union all
select null, null, 'unmapped_bank_account', null, null, ba.id, null, ba.name, null, null, null, null,
       coalesce(ba.iban_masked, ba.identification_hash),
       null, null, null, null, null, null, null, null
from public.bank_accounts ba
where ba.account_id is null
union all
select al.budget_id, ab.name, 'alert', null, null, al.id, al.created_at::date, null, null, null, null, null,
       al.kind || ': ' || al.message,
       null, null, null, null, null, null, null, null
from public.alerts al
left join public.budgets ab on ab.id = al.budget_id
where al.resolved_at is null;
comment on view public.v_review is
  'The review list (bank-sync.md §12): unapproved, uncategorised, needs_review (transfer_ambiguous: pick the partner from transfer_candidates(); possible_duplicate: resolve_possible_duplicate()), stale pending rows (bank rows: missed for 7 days by fetches that covered their date; CSV rows: not in an upload for 7 days; dismiss_pending()), held bank rows (before_opening: resolve_held_row(); dismissed ones leave the list), unmapped bank accounts (budget_id null) and open alerts. A transaction can appear under several items. category_name is the suggested category and rule says why; version is what update_transaction and delete_transaction compare.';

-- 3. retry_held_rows ---------------------------------------------------------------------------------

-- The account's rows held because they were dated before it opened go through import_rows() once
-- more, after a rule change: each claims a twin, is skipped (amount 0) or is held again. Rows on or
-- after the opening date are apply_account_held_rows()'s (they would be inserted). The held copies
-- go first, as there: a row held again is written under the new batch.
create function public.retry_held_rows(p_account uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_caller text := private.import_caller();
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  a record;
  g record;
  v_batch uuid;
  v_res jsonb;
  n_retried int := 0; n_matched int := 0; n_dup int := 0; n_skipped int := 0; n_held int := 0;
begin
  select x.id, x.budget_id, x.opened_on, x.closed_at into a from public.accounts x
  where x.id = p_account and (v_caller <> 'user' or x.budget_id in (select private.my_budget_ids()))
  for update;
  if not found then
    raise exception 'no account % in your budgets', p_account using errcode = 'P0002';
  end if;
  if v_caller = 'user' then
    perform private.require_member(a.budget_id);
  end if;
  if a.closed_at is not null then
    raise exception 'the account is closed; nothing can be imported into it' using errcode = '22023';
  end if;

  for g in
    select ib.source, array_agg(br.id) as ids,
           jsonb_agg(br.payload order by (br.payload ->> 'date')::date, ib.created_at,
                     nullif(br.payload ->> 'line', '')::int, br.fetched_at, br.id) as rows
    from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
    where ib.account_id = a.id and br.held_reason = 'before_opening' and br.transaction_id is null
      and (br.payload ->> 'date')::date < a.opened_on
    group by ib.source
    order by ib.source
  loop
    delete from public.bank_rows where id = any(g.ids);
    insert into public.import_batches (budget_id, account_id, source, file_name, created_by)
    values (a.budget_id, a.id, g.source, 'held rows retried', private.actor())
    returning id into v_batch;
    v_res := public.import_rows(v_batch, jsonb_build_object('today', v_today, 'rows', g.rows), true);
    if coalesce((v_res ->> 'new')::int, 0) <> 0 then
      raise exception 'a re-try of held rows inserted % rows; nothing was changed', v_res ->> 'new' using errcode = 'XX000';
    end if;
    n_retried := n_retried + cardinality(g.ids);
    n_matched := n_matched + coalesce((v_res ->> 'matched')::int, 0);
    n_dup := n_dup + coalesce((v_res ->> 'duplicate')::int, 0);
    n_skipped := n_skipped + coalesce((v_res ->> 'skipped')::int, 0);
    n_held := n_held + coalesce((v_res ->> 'held')::int, 0);
  end loop;

  perform private.try_sync_alerts(array['held_rows'], a.budget_id, null, v_today);
  return jsonb_build_object('account_id', a.id, 'retried', n_retried, 'matched', n_matched, 'duplicate', n_dup,
                            'skipped', n_skipped, 'held', n_held);
end $$;
comment on function public.retry_held_rows(uuid) is
  'The account''s rows held before_opening and dated before its opening date go through import_rows() again (bank-sync.md §4 "Migrated history and held rows"): each claims a twin under the current rules (matched), is a duplicate, is skipped (amount 0) or is held again; a re-try never inserts. Returns {account_id, retried, matched, duplicate, skipped, held}. A member of the account''s budget, or the database owner after a migration; audited.';

-- 4. resolve_held_row --------------------------------------------------------------------------------

-- One row held before its account opened, from the review list: already in the budget (kept as
-- dismissed, so its key is a duplicate from now on) or imported as new past step 0.
create function public.resolve_held_row(p_row uuid, p_import boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  h record;
  v_start date;
  v_batch uuid;
  v_res jsonb;
begin
  perform private.require_user();
  if p_import is null then
    raise exception 'p_import is required: false for a row already in the budget, true to import it' using errcode = '22004';
  end if;
  select br.id, br.payload, br.held_reason, br.transaction_id, (br.payload ->> 'date')::date as day,
         ib.budget_id, ib.account_id, ib.source, a.closed_at
  into h
  from public.bank_rows br
  join public.import_batches ib on ib.id = br.import_batch_id
  join public.accounts a on a.id = ib.account_id
  where br.id = p_row and ib.budget_id in (select private.my_budget_ids())
  for update of br;
  if not found then
    raise exception 'no held bank row % in your budgets', p_row using errcode = 'P0002';
  end if;
  perform private.require_member(h.budget_id);
  if h.held_reason is distinct from 'before_opening' or h.transaction_id is not null then
    raise exception 'only a row held because it is dated before its account opened is settled here' using errcode = '22023';
  end if;

  if not p_import then
    update public.bank_rows
    set held_reason = 'dismissed',
        payload = payload || jsonb_build_object('dismissed', jsonb_build_object('on', v_today, 'by', private.actor()))
    where id = h.id;
  else
    if h.closed_at is not null then
      raise exception 'the account is closed; nothing can be imported into it' using errcode = '22023';
    end if;
    select min(t.date) into v_start from public.transactions t
    where t.account_id = h.account_id and t.kind = 'starting_balance' and t.deleted_at is null;
    if h.day < v_start then
      raise exception 'this row is older than the account''s starting balance of %, which already counts it', v_start
        using errcode = '22023', hint = 'Mark it as already in the budget, or move the opening date earlier in the account''s settings.';
    end if;
    delete from public.bank_rows where id = h.id;
    insert into public.import_batches (budget_id, account_id, source, file_name, created_by)
    values (h.budget_id, h.account_id, h.source, 'held row imported', private.actor())
    returning id into v_batch;
    v_res := public.import_rows(v_batch, jsonb_build_object(
      'today', v_today, 'rows', jsonb_build_array(h.payload || jsonb_build_object('allow_before_opening', true))), true);
  end if;

  perform private.try_sync_alerts(array['held_rows'], h.budget_id, null, v_today);
  return jsonb_build_object('row_id', h.id, 'dismissed', not p_import,
                            'new', coalesce((v_res ->> 'new')::int, 0), 'matched', coalesce((v_res ->> 'matched')::int, 0),
                            'duplicate', coalesce((v_res ->> 'duplicate')::int, 0), 'held', coalesce((v_res ->> 'held')::int, 0));
end $$;
comment on function public.resolve_held_row(uuid, boolean) is
  'The review list''s answer to a row held before its account opened (bank-sync.md §4 "Migrated history and held rows"): p_import false keeps it in bank_rows as dismissed (already in the budget; its key counts as a duplicate from now on), true imports it past step 0 through import_rows() in a new batch (claimed if a twin appeared, else a new unapproved row at its date); importing a row older than the account''s earliest starting balance is refused (22023). Returns {row_id, dismissed, new, matched, duplicate, held}. A member of the budget; audited; not Claude''s.';

-- 5. Grants -------------------------------------------------------------------------------------------

revoke all on function public.retry_held_rows(uuid), public.resolve_held_row(uuid, boolean) from public, anon;
grant execute on function public.retry_held_rows(uuid), public.resolve_held_row(uuid, boolean) to authenticated;
