-- Bank sync fixes after the M3a review (docs/bank-sync.md §3 steps 3–4, §4 step 2, §8; M3a).
-- The functions of migrations 20261022040000 and 20261022040100 with these changes, everything
-- else as it was:
--
-- * import_rows(), step 2: the ±3% claim leaves a reconciled pending row alone (its amount is
--   what was reconciled), and candidates rank by how close the amount is, so an exact twin
--   always wins and a re-priced row takes the nearest one.
-- * eb_store_balance, eb_import_rows and eb_run_finish take the run's lease (p_lease), which
--   eb_run_checkpoint already compares through the state: an invocation that lost the run to
--   another (a handoff that timed out after the next invocation had taken over) can no longer
--   write to it or end it. A trigger drops the PSU details from the state whenever a run stops
--   running, whatever the outcome (finish, too many hops, superseded).
-- * eb_import_rows locks the bank account before it reads the mapping, so a page and
--   map_bank_account() never interleave and no row is left waiting on a linked account unseen.
--   A page that import_rows() refuses for a mapped account (no rate for its currency yet, a
--   closed account) is held for apply_held_rows() instead of ending the pull, and the result
--   says why. With p_replace_pending (the pull's last call per account, sent even when it has no
--   rows) the fetch's pending rows replace the account's held ones, so a pending row held by an
--   earlier fetch that has booked since is not imported twice.
-- * apply_unmapped never splits an account's pending rows across calls: step 4's occurrence
--   count starts again in every import_rows() call, so two identical pending rows in two calls
--   would collapse into one.
-- * bank_account_summary(): the opening balance subtracts only the rows dated up to the
--   balance's own date (a closing booked balance is usually yesterday's).

-- 1. import_rows(), step 2 -------------------------------------------------------------------------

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
            and x.kind = 'normal' and not x.is_split
            and (x.amount = r.amount
                 or (r.orig_ccy is not null and r.orig_ccy <> acct.currency and x.transfer_id is null
                     and x.cleared <> 'reconciled'
                     and sign(x.amount) = sign(r.amount) and abs(x.amount - r.amount) * 100 <= abs(r.amount) * 3))
            and x.bank_date between coalesce(r.tday, r.day) - 3 and coalesce(r.tday, r.day) + 3
            and x.id <> all(v_claimed) and x.import_batch_id is distinct from p_batch
          order by abs(x.amount - r.amount),
                   (lower(coalesce(public.normalise_payee(x.bank_payee_raw), '')) = lower(v_payee_norm) and v_payee_norm <> '') desc,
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
                amount = case when x.transfer_id is null then r.amount else x.amount end,
                amount_budget_overridden = case when x.transfer_id is null and x.amount <> r.amount then false
                                                else x.amount_budget_overridden end,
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
  'The import pipeline (bank-sync.md §4–§7) for one batch of normalised rows: held, exact id, pending and unlinked twins, insert, payee rules, auto-categorisation, transfer matching. Enable Banking batches: booked rows carry eb: references, pending rows none; ±3% on pending claims (not reconciled ones, nearest amount first) when the row shows another original currency; the raw bank row is kept in source_ref.raw. p_commit = false reports exactly what a commit would do and writes nothing. Security definer: a member of the batch''s budget, or the service role with app.job.';

-- 2. The run's lease, and the PSU details only while it runs ---------------------------------------

-- The running run under this lease, locked; 55000 otherwise, which the worker reads as "lost".
create function private.eb_leased_run(p_run uuid, p_lease text) returns public.sync_runs
language plpgsql set search_path = '' as $$
declare
  r public.sync_runs;
begin
  select x.* into r from public.sync_runs x
  where x.id = p_run and x.status = 'running' and p_lease is not null and x.state ->> 'lease' = p_lease
  for update;
  if not found then
    raise exception 'run % is not running under this lease', p_run using errcode = '55000';
  end if;
  return r;
end $$;

create function private.sync_runs_drop_psu() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.status <> 'running' and new.state ? 'psu' then
    new.state := new.state - 'psu';
  end if;
  return new;
end $$;
create trigger sync_runs_drop_psu before insert or update of status, state on public.sync_runs
  for each row execute function private.sync_runs_drop_psu();

-- 3. The worker's writes under the lease -----------------------------------------------------------

drop function public.eb_store_balance(uuid, uuid, bigint, text, date);
drop function public.eb_import_rows(uuid, uuid, jsonb, date);
drop function public.eb_run_finish(uuid, public.run_status, text, boolean);

create function public.eb_store_balance(p_run uuid, p_lease text, p_bank_account uuid, p_amount bigint, p_type text,
                                        p_date date) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.sync_runs;
begin
  r := private.eb_leased_run(p_run, p_lease);
  perform pg_catalog.set_config('app.job', r.job, true);
  update public.bank_accounts
  set balance_amount = p_amount, balance_type = left(p_type, 8), balance_date = p_date, balance_fetched_at = pg_catalog.now()
  where id = p_bank_account and connection_id = r.connection_id;
end $$;
comment on function public.eb_store_balance(uuid, text, uuid, bigint, text, date) is
  'eb-sync-worker: GET /balances'' preferred balance on a bank account of the run''s connection, under the run''s lease. Service role only.';

-- A bank account's rows waiting in bank_rows (held_reason unmapped: waiting to go into the
-- linked account), once per key: the booked row's eb: reference, or for a pending row its date,
-- amount, payee and occurrence in this call. Returns how many were new.
create function private.eb_hold_rows(p_bank_account uuid, p_rows jsonb) returns int
language plpgsql set search_path = '' as $$
declare
  v_n int;
begin
  with x as (
    select e, n, e ->> 'status' as status, (e ->> 'date')::date as day, (e ->> 'transaction_date')::date as tday,
           (e ->> 'amount')::bigint as amount, nullif(btrim(e ->> 'payee_raw'), '') as payee_raw
    from jsonb_array_elements(p_rows) with ordinality j(e, n)
  ), k as (
    select x.*,
           case when x.status = 'booked' then x.e ->> 'bank_reference'
                else format('pending:%s:%s:%s:%s', coalesce(x.tday, x.day), x.amount, pg_catalog.md5(coalesce(x.payee_raw, '')),
                            row_number() over (partition by x.status, coalesce(x.tday, x.day), x.amount, x.payee_raw order by x.n))
           end as key
    from x
  ), fresh as (
    select distinct on (k.key) k.* from k
    where not exists (select 1 from public.bank_rows br
                      where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.payload ->> 'key' = k.key)
    order by k.key, k.n
  )
  insert into public.bank_rows (bank_account_id, bank_status, booking_date, value_date, transaction_date, amount, currency,
                                payee_raw, memo, entry_reference, payload, held_reason)
  select p_bank_account, f.status::public.bank_status, case when f.status = 'booked' then f.day end,
         (f.e ->> 'value_date')::date, coalesce(f.tday, f.day), f.amount, f.e ->> 'currency', f.payee_raw,
         nullif(btrim(f.e ->> 'memo'), ''), nullif(f.e ->> 'entry_reference', ''),
         f.e || jsonb_build_object('key', f.key), 'unmapped'
  from fresh f;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

create function public.eb_import_rows(p_run uuid, p_lease text, p_bank_account uuid, p_rows jsonb,
                                      p_today date default null, p_replace_pending boolean default false)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.sync_runs;
  ba record;
  v_batch uuid;
  v_res jsonb;
  v_n int := 0;
  v_rows int;
  v_error text;
begin
  r := private.eb_leased_run(p_run, p_lease);
  -- the bank account first, locked: map_bank_account() waits for this page, or this page for it
  perform 1 from public.bank_accounts x where x.id = p_bank_account and x.connection_id = r.connection_id for update;
  if not found then
    raise exception 'bank account % is not on this run''s connection', p_bank_account using errcode = 'P0002';
  end if;
  select x.id, x.account_id, a.budget_id into ba
  from public.bank_accounts x left join public.accounts a on a.id = x.account_id
  where x.id = p_bank_account;
  perform private.eb_check_rows(p_rows);
  perform pg_catalog.set_config('app.job', r.job, true);
  v_rows := jsonb_array_length(p_rows);

  if p_replace_pending then
    -- the fetch's pending rows are the bank's whole pending list: older held ones are gone or booked
    delete from public.bank_rows br
    where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null
      and br.bank_status = 'pending';
  end if;

  update public.bank_accounts x
  set last_booked_date = greatest(x.last_booked_date, (select max((e ->> 'date')::date) from jsonb_array_elements(p_rows) e
                                                       where e ->> 'status' = 'booked'))
  where x.id = p_bank_account and exists (select 1 from jsonb_array_elements(p_rows) e where e ->> 'status' = 'booked');

  if v_rows = 0 then
    return jsonb_build_object('mapped', ba.account_id is not null, 'rows', 0, 'new', 0, 'pending', 0, 'duplicate', 0,
                              'matched', 0, 'held', 0);
  end if;

  if ba.account_id is not null then
    begin  -- a savepoint: a page the account cannot take yet waits for apply_held_rows()
      insert into public.import_batches (budget_id, account_id, source, created_by)
      values (ba.budget_id, ba.account_id, 'enable_banking', private.actor())
      returning id into v_batch;
      v_res := public.import_rows(v_batch, jsonb_build_object('rows', p_rows, 'today', p_today), true);
    exception when others then
      v_error := sqlerrm;
    end;
    if v_error is null then
      update public.sync_runs
      set rows_new = rows_new + (v_res ->> 'new')::int - (v_res ->> 'pending')::int,
          rows_pending = rows_pending + (v_res ->> 'pending')::int,
          rows_updated = rows_updated + (v_res ->> 'matched')::int,
          rows_held = rows_held + (v_res ->> 'held')::int
      where id = p_run;
      return jsonb_build_object('mapped', true) || v_res;
    end if;
  end if;

  v_n := private.eb_hold_rows(p_bank_account, p_rows);
  update public.sync_runs set rows_held = rows_held + v_n where id = p_run;
  return jsonb_build_object('mapped', ba.account_id is not null, 'rows', v_rows, 'new', 0, 'pending', 0,
                            'duplicate', v_rows - v_n, 'matched', 0, 'held', v_n)
         || case when v_error is not null then jsonb_build_object('error', v_error) else '{}' end;
end $$;
comment on function public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean) is
  'eb-sync-worker: one page (≤ 500 rows) for one bank account of the run''s connection, under the run''s lease: through import_rows() into the mapped account (an enable_banking batch), or held in bank_rows (unmapped) once per key until the owner maps it, or held with the error when import_rows() refuses the page. p_replace_pending: these are the fetch''s pending rows, replacing the held ones. Adds the counts to the run. Service role only.';

create function public.eb_run_finish(p_run uuid, p_lease text, p_status public.run_status, p_error_code text default null,
                                     p_needs_reconsent boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  if p_status = 'running' then
    raise exception 'a finished run is ok, partial or error' using errcode = '22023';
  end if;
  perform private.eb_leased_run(p_run, p_lease);
  update public.sync_runs x
  set status = p_status, finished_at = pg_catalog.now(), error_code = left(p_error_code, 64)
  where x.id = p_run
  returning x.id, x.job, x.connection_id, x.status, x.rows_new, x.rows_updated, x.rows_pending, x.rows_held into r;
  perform pg_catalog.set_config('app.job', r.job, true);
  update public.bank_connections c
  set last_success_at = case when p_status = 'ok' then pg_catalog.now() else c.last_success_at end,
      last_error_code = case when p_status = 'ok' then null else left(p_error_code, 64) end,
      status = case when p_needs_reconsent then 'needs_reconsent'::public.connection_status else c.status end
  where c.id = r.connection_id;
  if p_needs_reconsent then
    insert into public.alerts (user_id, kind, message, dedupe_key)
    select c.owner_user_id, 'needs_reconsent', 'Your bank connection to ' || c.aspsp_name || ' needs to be renewed.',
           'reconsent:' || c.id
    from public.bank_connections c where c.id = r.connection_id
    on conflict (user_id, dedupe_key) where resolved_at is null do nothing;
  end if;
  return jsonb_build_object('run_id', r.id, 'status', r.status, 'rows_new', r.rows_new, 'rows_updated', r.rows_updated,
                            'rows_pending', r.rows_pending, 'rows_held', r.rows_held);
end $$;
comment on function public.eb_run_finish(uuid, text, public.run_status, text, boolean) is
  'eb-sync-worker: the run''s outcome, under the run''s lease; ok records last_success_at; a session error sets the connection needs_reconsent with an alert (bank-sync.md §8–§9). The PSU details leave the state (trigger sync_runs_drop_psu). Service role only.';

-- 4. The owner's writers ---------------------------------------------------------------------------

-- Up to p_limit of a linked bank account's waiting booked rows, oldest first, through
-- import_rows(); its pending rows go with the last booked ones, all in one call, so step 4's
-- occurrence count sees every one of them (a call may then exceed p_limit by the pending rows).
create or replace function private.apply_unmapped(p_bank_account uuid, p_limit int) returns jsonb
language plpgsql set search_path = '' as $$
declare
  ba record;
  v_limit int := greatest(coalesce(p_limit, 500), 1);
  v_booked int;
  v_ids uuid[];
  v_rows jsonb;
  v_batch uuid;
  v_res jsonb;
  v_remaining int;
begin
  select x.id, x.account_id, a.budget_id into ba
  from public.bank_accounts x join public.accounts a on a.id = x.account_id
  where x.id = p_bank_account;
  if not found then
    raise exception 'bank account % is not linked to an account', p_bank_account using errcode = '22023';
  end if;
  select count(*)::int into v_booked from public.bank_rows br
  where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null
    and br.bank_status <> 'pending';
  select array_agg(s.id order by s.ord), jsonb_agg(s.payload order by s.ord) into v_ids, v_rows
  from (select br.id, br.payload,
               row_number() over (order by br.bank_status = 'pending', coalesce(br.booking_date, br.transaction_date, br.value_date),
                                           br.fetched_at, br.id) as ord
        from public.bank_rows br
        where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null
          and (br.bank_status <> 'pending' or v_booked <= v_limit)
        order by ord
        limit case when v_booked > v_limit then v_limit end) s;
  if v_ids is null then
    return jsonb_build_object('applied', 0, 'remaining', 0);
  end if;
  insert into public.import_batches (budget_id, account_id, source, created_by)
  values (ba.budget_id, ba.account_id, 'enable_banking', private.actor())
  returning id into v_batch;
  v_res := public.import_rows(v_batch, jsonb_build_object('rows', v_rows), true);
  delete from public.bank_rows where id = any(v_ids);
  select count(*) into v_remaining from public.bank_rows br
  where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null;
  return jsonb_build_object('applied', cardinality(v_ids), 'remaining', v_remaining,
                            'new', v_res -> 'new', 'pending', v_res -> 'pending', 'duplicate', v_res -> 'duplicate',
                            'matched', v_res -> 'matched', 'held', v_res -> 'held', 'transfers', v_res -> 'transfers');
end $$;

-- What the mapping screen offers for a new account (bank-sync.md §3 step 4): an opening balance
-- of the bank balance less the waiting booked rows dated up to the balance's date (less the
-- pending rows up to that date too when the balance is an "available" one, which counts them),
-- dated the earliest waiting row.
create or replace function public.bank_account_summary(p_bank_account uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_user uuid := private.require_user();
  ba record;
  s record;
begin
  select x.id, x.name, x.currency, x.iban_masked, x.account_id, x.balance_amount, x.balance_type, x.balance_date, c.owner_user_id
  into ba
  from public.bank_accounts x join public.bank_connections c on c.id = x.connection_id
  where x.id = p_bank_account;
  if not found or ba.owner_user_id <> v_user then
    raise exception 'no bank account % in your connections', p_bank_account using errcode = 'P0002';
  end if;
  select count(*)::int as n, count(*) filter (where br.bank_status = 'booked')::int as booked,
         coalesce(sum(br.amount) filter (where br.bank_status = 'booked'), 0)::bigint as booked_sum,
         coalesce(sum(br.amount) filter (where br.bank_status = 'pending'), 0)::bigint as pending_sum,
         coalesce(sum(br.amount) filter (where br.bank_status = 'booked'
                                           and (ba.balance_date is null or br.booking_date <= ba.balance_date)), 0)::bigint as booked_in,
         coalesce(sum(br.amount) filter (where br.bank_status = 'pending'
                                           and (ba.balance_date is null
                                                or coalesce(br.transaction_date, br.value_date) <= ba.balance_date)), 0)::bigint
           as pending_in,
         min(coalesce(br.booking_date, br.transaction_date, br.value_date)) as earliest,
         max(coalesce(br.booking_date, br.transaction_date, br.value_date)) as latest
  into s
  from public.bank_rows br
  where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null;
  return jsonb_build_object(
    'bank_account_id', ba.id, 'name', ba.name, 'currency', ba.currency, 'iban_masked', ba.iban_masked,
    'account_id', ba.account_id, 'balance_amount', ba.balance_amount, 'balance_type', ba.balance_type,
    'balance_date', ba.balance_date, 'held_rows', s.n, 'booked_rows', s.booked, 'booked_sum', s.booked_sum,
    'pending_sum', s.pending_sum, 'earliest', s.earliest, 'latest', s.latest,
    'opening_balance', case when ba.balance_amount is not null
                            then ba.balance_amount - s.booked_in
                                 - case when ba.balance_type like '%AV' then s.pending_in else 0 end end,
    'opened_on', s.earliest);
end $$;

-- Grants: the eb_* steps for the Edge Functions' service role only.
revoke all on function private.eb_leased_run(uuid, text), private.eb_hold_rows(uuid, jsonb),
  private.sync_runs_drop_psu() from public;
revoke all on function public.eb_store_balance(uuid, text, uuid, bigint, text, date),
  public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean),
  public.eb_run_finish(uuid, text, public.run_status, text, boolean)
  from public, anon, authenticated;
grant execute on function public.eb_store_balance(uuid, text, uuid, bigint, text, date),
  public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean),
  public.eb_run_finish(uuid, text, public.run_status, text, boolean)
  to service_role;
