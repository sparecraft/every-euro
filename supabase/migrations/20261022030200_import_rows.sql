-- import_rows(p_batch, p_rows, p_commit): the import pipeline of docs/bank-sync.md §4 for CSV
-- and manual sources, with §5–§7 after it (data-model.md §1 decision 8, §4). Bank-API rows take
-- the same path with the bank reference the caller computed; the Enable Banking specifics
-- (identification_hash references, PTSB's possible_duplicate, ±3% for foreign originals,
-- pending_stale accounting) are M3. M1c.
--
-- p_rows is an array of normalised rows, or an object {today, account_id, file_name, source,
-- rows}. A row: {line, date, amount, currency?, payee_raw?, memo?, status, transaction_date?,
-- fee?, bank_reference?, source_id?}: date YYYY-MM-DD (the adapter's date column), amount
-- signed integer cents in the account's currency, status booked | pending | reverted, fee true
-- for a Revolut fee row. today (default: today in Europe/Dublin) decides what is future-dated.
-- A batch id that does not exist yet is created for p_rows.account_id when committing (the
-- app's CSV upload, source csv or manual); Edge Functions create their batch first.
--
-- Callers: a signed-in member of the batch's budget (the app), the service role with app.job
-- set (Edge Functions, M3), or a direct database session (postgres). Claude never imports.
--
-- Per row, pending rows first, then reverted ones, then booked ones (each in file order), so a
-- row the file still lists as pending is never claimed by a booked one; one advisory lock per
-- budget serialises imports:
-- reverted → soft-delete the pending twin (or flag it when it is in a transfer); future-dated
-- → held (future_date); exact id (bank_reference, else source_id, else pending_key) → nothing
-- to do, a duplicate (bank fields refreshed for bank references); booked → claim a pending
-- twin, then an unlinked twin (for CSV an existing bank row makes the CSV row a duplicate,
-- never a conversion); dated before the account opened → held (before_opening); otherwise
-- insert: cleared per status, unapproved unless a rule approves, payee and category per §5–§6,
-- amount_budget by the pricing trigger (rules §12: the rate for the date, an error if none).
-- Then each new or converted booked row looks for its transfer partner (§7): linked when each
-- row is the other's only candidate, flagged transfer_ambiguous when there is a candidate but
-- not one that pairs only with it (or the link would fail its checks).
--
-- Identity: CSV rows get source_id csv:<account>:<date>:<amount>:<payee tag>:<n>, the payee
-- tag being the first 8 hex digits of md5 of the bank's payee text with whitespace runs made
-- one space (no case folding, so no locale), and n counting the same date, amount and payee
-- among the file's booked rows (fee rows count separately and end in :fee). With the payee in
-- the id, only interchangeable rows depend on the file's order, so a later export that lists
-- a same-day, same-amount row first cannot take an earlier row's id. A claimed row that
-- already had a source id keeps it and records the CSV id in source_ref.csv_id. Pending rows
-- get pending_key p:<account>:<date>:<amount>:<normalised payee>:<n>; a converted row keeps
-- its old key in source_ref.pending_key, so an older file that still lists it as pending
-- does not bring it back. Soft-deleted rows still hold their ids, so a deleted import is not
-- re-created by the next upload. Claims never take a row twice in one batch (an exact-id match
-- counts as taken), nor a row the batch itself inserted.
--
-- p_commit = false is a dry run: the same work inside a savepoint that is rolled back, with the
-- deferred checks run before the rollback, so the counts, the held rows and the transfers it
-- reports are exactly what a commit would do, and nothing is written. A commit marks the batch confirmed with its counts. Returns
-- {batch_id, committed, rows, new, pending, duplicate, matched, reverted, skipped, held,
--  transfers, ambiguous, auto_approved, held_rows: [{line, date, amount, payee_raw, reason}]}.

-- A claimed row that kept its own source id records the CSV id here; the exact-id step looks
-- it up per row, so it needs an index.
create index transactions_csv_id on public.transactions (account_id, (source_ref ->> 'csv_id'))
  where source_ref ? 'csv_id';
-- Likewise the pending key a converted row had.
create index transactions_old_pending_key on public.transactions (account_id, (source_ref ->> 'pending_key'))
  where source_ref ? 'pending_key';

-- Who may import: 'user' (a member is checked by the caller), 'service' or 'db'.
create function private.import_caller() returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_claims jsonb := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
begin
  if session_user::text like 'claude\_%' then
    raise exception 'Claude Code does not import rows' using errcode = '42501';
  end if;
  if private.app_user_id() is not null then
    return 'user';
  end if;
  if v_claims ->> 'role' = 'service_role' then
    if nullif(current_setting('app.job', true), '') is null then
      raise exception 'the service role imports only with app.job set (the job, for the audit log)' using errcode = '42501';
    end if;
    return 'service';
  end if;
  if v_claims is null or v_claims = '{}'::jsonb then
    return 'db';
  end if;
  raise exception 'a signed-in user is required' using errcode = '42501';
end $$;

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
  v_cands uuid[];
  v_held_rows jsonb := '[]';
  n_rows int := 0; n_new int := 0; n_pending int := 0; n_dup int := 0; n_matched int := 0; n_reverted int := 0;
  n_skipped int := 0; n_held int := 0; n_transfers int := 0; n_ambiguous int := 0; n_auto int := 0;
  v_result jsonb;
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

  perform pg_advisory_xact_lock(4203, hashtext(v_budget::text));
  -- the keys of this account's rows still held from earlier uploads (resolved when they arrive)
  v_held_keys := array(select br.payload ->> 'key' from public.bank_rows br
                       join public.import_batches ib on ib.id = br.import_batch_id
                       where ib.account_id = v_account and br.transaction_id is null and br.held_reason is not null);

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
               left(pg_catalog.md5(btrim(regexp_replace(coalesce(e ->> 'payee_raw', ''), '[ \t\r\n]+', ' ', 'g'))), 8) as payee_tag
        from jsonb_array_elements(v_rows) with ordinality as j(e, n)
      )
      select x.*,
             row_number() over (partition by x.status, x.day, x.amount, x.payee_tag, x.fee order by x.n) as occ,
             row_number() over (partition by x.status, coalesce(x.tday, x.day), x.amount, x.payee_norm order by x.n) as occ_pending
      from x
      order by case x.status when 'pending' then 0 when 'reverted' then 1 else 2 end, x.n
    loop
      n_rows := n_rows + 1;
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
          v_claimed := v_claimed || v_id;
          if v_key = any(v_held_keys) then
            update public.bank_rows br set transaction_id = v_id
            from public.import_batches ib
            where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
              and br.held_reason is not null and br.payload ->> 'key' = v_key;
          end if;
          continue;
        end if;

        -- 2. a pending twin, 3. an unlinked twin (booked rows; a manual batch claims nothing)
        v_twin := null;
        if r.status = 'booked' and v_source <> 'manual' then
          select x.id into v_twin from public.transactions x
          where x.account_id = v_account and x.deleted_at is null and x.bank_status = 'pending'
            and x.kind = 'normal' and not x.is_split and x.amount = r.amount
            and x.bank_date between coalesce(r.tday, r.day) - 3 and coalesce(r.tday, r.day) + 3
            and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
          order by (lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm) and v_payee_norm <> '') desc,
                   abs(x.bank_date - coalesce(r.tday, r.day)), x.created_at, x.id
          limit 1
          for update of x;
          v_twin_is_bank := false;
          if v_twin is null then
            select x.id, x.bank_reference is not null into v_twin, v_twin_is_bank
            from public.transactions x
            left join public.payees p on p.id = x.payee_id
            where x.account_id = v_account and x.deleted_at is null and x.kind = 'normal' and not x.is_split
              and x.amount = r.amount and x.bank_status is distinct from 'pending'
              and (x.bank_date between r.day - 1 and r.day + 1 or x.date between r.day - 1 and r.day + 1)
              and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
              and case when v_source = 'csv'
                       then coalesce(x.source_id, '') not like 'csv:%' and x.source_ref ->> 'csv_id' is null
                       else x.bank_reference is null
                            and (x.import_source in ('manual', 'ynab', 'csv') or x.source_id like 'csv:%') end
            order by (lower(coalesce(public.normalise_payee(x.bank_payee_raw), p.name, '')) = lower(v_payee_norm)
                      and v_payee_norm <> '') desc,
                     least(abs(coalesce(x.bank_date, x.date) - r.day), abs(x.date - r.day)), x.created_at, x.id
            limit 1
            for update of x;
          end if;
        end if;
        if v_twin is not null then
          v_claimed := v_claimed || v_twin;
          if v_twin_is_bank and v_source = 'csv' then
            n_dup := n_dup + 1;  -- the bank already delivered it
          else
            update public.transactions x
            set bank_status = 'booked', bank_date = r.day,
                date = case when x.transfer_id is not null or x.cleared = 'reconciled' then x.date else r.day end,
                cleared = case when x.cleared = 'reconciled' then x.cleared else 'cleared' end,
                pending_key = null,
                bank_reference = coalesce(x.bank_reference, v_ref),
                source_id = coalesce(x.source_id, v_sid),
                source_ref = nullif(coalesce(x.source_ref, '{}')
                                    || case when v_sid is not null and x.source_id is not null and x.source_id <> v_sid
                                            then jsonb_build_object('csv_id', v_sid) else '{}' end
                                    || case when x.pending_key is not null
                                            then jsonb_build_object('pending_key', x.pending_key) else '{}' end,
                                    '{}'::jsonb),
                bank_payee_raw = coalesce(r.payee_raw, x.bank_payee_raw),
                bank_memo = coalesce(r.memo, x.bank_memo),
                last_seen_at = pg_catalog.now()
            where x.id = v_twin;
            v_touched := v_touched || v_twin;
            n_matched := n_matched + 1;
          end if;
          if v_key = any(v_held_keys) then
            update public.bank_rows br set transaction_id = v_twin
            from public.import_batches ib
            where ib.id = br.import_batch_id and ib.account_id = v_account and br.transaction_id is null
              and br.held_reason is not null and br.payload ->> 'key' = v_key;
          end if;
          continue;
        end if;

        if r.day < acct.opened_on then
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
                  r.e || jsonb_build_object('key', v_key), v_held_reason);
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
              pg_catalog.now(), jsonb_strip_nulls(jsonb_build_object('line', r.line, 'rule', v_rules.rule)), p_batch)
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

    update public.payee_aliases a set hits = a.hits + h.n
    from (select x as id, count(*)::int as n from unnest(v_hits) x group by x) h
    where a.id = h.id;

    v_held_rows := coalesce((select jsonb_agg(h order by (h ->> 'line')::int) from jsonb_array_elements(v_held_rows) h), '[]');
    v_result := jsonb_build_object(
      'batch_id', p_batch, 'committed', p_commit, 'rows', n_rows, 'new', n_new, 'pending', n_pending,
      'duplicate', n_dup, 'matched', n_matched, 'reverted', n_reverted, 'skipped', n_skipped, 'held', n_held,
      'transfers', n_transfers, 'ambiguous', n_ambiguous, 'auto_approved', n_auto, 'held_rows', v_held_rows);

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
  'The import pipeline (bank-sync.md §4–§7) for one batch of normalised rows: held, exact id, pending and unlinked twins, insert, payee rules, auto-categorisation, transfer matching. p_commit = false reports exactly what a commit would do and writes nothing. Security definer: a member of the batch''s budget, or the service role with app.job.';

revoke all on function private.import_caller() from public;
