-- Account settings from the app (docs/budget-rules.md §7, §10; bank-sync.md §4 step 0;
-- data-model.md §4). M6.
--
-- * update_account(p_account, p_name, p_note, p_opened_on): a member renames an account, sets its
--   note and moves its opening date (null keeps it). The opening date is never after today and
--   never after a row the account already holds from its opening on: moving it later past such a
--   row would leave that row dated before the account opened. Moving it earlier is always
--   possible (rows of a migrated account may already predate it: the YNAB cutover date plays
--   opened_on's role, bank-sync.md §11 "As built (M2)"). A closed account keeps its date.
--   Returns the account and its rows held before_opening: how many now fall on or after the
--   opening date (ready to import) and how many still fall before it.
-- * Trigger account_opened_on_check holds the same rule for any update of opened_on (the column
--   grant of M1a stays), so a direct PATCH cannot post-date rows either.
-- * apply_account_held_rows(p_account, p_rebase): the rows an import held because they were dated
--   before the account opened (bank_rows held_reason before_opening, under the account's import
--   batches: CSV uploads and bank fetches alike) that now fall on or after the opening date go
--   through import_rows() again, one new batch per source (csv, enable_banking), oldest first;
--   their held copies are removed first, so a row held again (a PTSB possible duplicate) is kept
--   under the new batch. apply_held_rows() (M3a) is the unmapped bank feed's path and leaves these.
--   With p_rebase the starting balance follows (rules §7: "It may be edited or re-dated later";
--   bank-sync.md §4 step 0 "offers to re-base the starting balance"): it was the balance on the
--   old opening date, which already counted the imported rows, so it loses their sum and moves to
--   the new opening date (written when there was none, removed when it comes to zero), and the
--   account's balance is what it was. Without p_rebase the rows are added to the balance (the
--   starting balance missed them). Returns the import counts, the rebase and what is still held.
-- None is Claude's (data-model.md §4: no accounts or amounts). The audit triggers record them.

-- 1. The opening-date rule ----------------------------------------------------------------------------

create function private.account_opened_on_check() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_first date;
begin
  select min(t.date) into v_first from public.transactions t
  where t.account_id = new.id and t.deleted_at is null and t.date >= old.opened_on and t.date < new.opened_on;
  if v_first is not null then
    raise exception 'this account has rows from %; it can open on % at the latest', v_first, v_first
      using errcode = '23514', hint = 'Move or delete those rows first, or keep the earlier opening date.';
  end if;
  return new;
end $$;
revoke all on function private.account_opened_on_check() from public;
create trigger account_opened_on_check before update of opened_on on public.accounts
  for each row when (new.opened_on > old.opened_on)
  execute function private.account_opened_on_check();

-- Rows held before the account opened: ready (on or after the opening date) and still before it.
create function private.held_before_opening(p_account uuid, p_opened_on date)
returns table (ready int, ready_from date, waiting int, waiting_from date)
language sql stable security definer set search_path = '' as $$
  select count(*) filter (where (br.payload ->> 'date')::date >= p_opened_on)::int,
         min((br.payload ->> 'date')::date) filter (where (br.payload ->> 'date')::date >= p_opened_on),
         count(*) filter (where (br.payload ->> 'date')::date < p_opened_on)::int,
         min((br.payload ->> 'date')::date) filter (where (br.payload ->> 'date')::date < p_opened_on)
  from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
  where ib.account_id = p_account and br.held_reason = 'before_opening' and br.transaction_id is null $$;
revoke all on function private.held_before_opening(uuid, date) from public;

-- 2. update_account -----------------------------------------------------------------------------------

create function public.update_account(p_account uuid, p_name text, p_note text, p_opened_on date) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_name text := nullif(btrim(regexp_replace(coalesce(p_name, ''), '\s+', ' ', 'g')), '');
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  a record;
  cur record;
  v_opened date;
  v_first date;
  h record;
begin
  perform private.require_user();
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if v_name is null then
    raise exception 'an account needs a name' using errcode = '22023';
  end if;
  if char_length(v_name) > 100 or char_length(coalesce(v_note, '')) > 1000 then
    raise exception 'the name is at most 100 characters and the note at most 1000' using errcode = '22023';
  end if;
  select x.opened_on into cur from public.accounts x where x.id = a.id;
  v_opened := coalesce(p_opened_on, cur.opened_on);
  if v_opened <> cur.opened_on then
    if a.closed then
      raise exception 'account % is closed; its opening date stays', a.name using errcode = '22023';
    end if;
    if v_opened > v_today then
      raise exception 'an account cannot open after today' using errcode = '22023';
    end if;
    if v_opened > cur.opened_on then
      select min(t.date) into v_first from public.transactions t
      where t.account_id = a.id and t.deleted_at is null and t.date >= cur.opened_on and t.date < v_opened;
      if v_first is not null then
        raise exception 'this account has rows from %; it can open on % at the latest', v_first, v_first
          using errcode = '22023';
      end if;
    end if;
  end if;
  update public.accounts set name = v_name, note = v_note, opened_on = v_opened
  where id = a.id and (name, note, opened_on) is distinct from (v_name, v_note, v_opened);
  select * into h from private.held_before_opening(a.id, v_opened);
  return jsonb_build_object('account_id', a.id, 'name', v_name, 'note', v_note, 'opened_on', v_opened,
                            'held_ready', h.ready, 'held_ready_from', h.ready_from,
                            'held_waiting', h.waiting, 'held_waiting_from', h.waiting_from);
end $$;
comment on function public.update_account(uuid, text, text, date) is
  'Rename an account of your budget, set its note and move its opening date (null keeps it): never after today, never after a row it holds from its opening on (moving earlier always works), and not for a closed account. Returns {account_id, name, note, opened_on, held_ready, held_ready_from, held_waiting, held_waiting_from}: the rows an import held before_opening that now fall on or after the opening date (apply_account_held_rows imports them) and those still before it. The app only; audited.';

-- 3. apply_account_held_rows ------------------------------------------------------------------------------

create function public.apply_account_held_rows(p_account uuid, p_rebase boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := (pg_catalog.now() at time zone 'Europe/Dublin')::date;
  a record;
  v_opened date;
  g record;
  v_batch uuid;
  v_res jsonb;
  v_sum bigint := 0;
  n_applied int := 0; n_new int := 0; n_dup int := 0; n_matched int := 0; n_held int := 0; n_transfers int := 0;
  sb record;
  v_rebase jsonb;
  h record;
begin
  perform private.require_user();
  if p_rebase is null then
    raise exception 'say whether the starting balance follows (p_rebase)' using errcode = '22004';
  end if;
  select * into a from private.member_account(p_account);
  perform private.require_member(a.budget_id);
  if a.closed then
    raise exception 'account % is closed', a.name using errcode = '22023';
  end if;
  select x.opened_on into v_opened from public.accounts x where x.id = a.id;

  for g in
    select ib.source, array_agg(br.id) as ids,
           jsonb_agg(br.payload order by (br.payload ->> 'date')::date, ib.created_at,
                     nullif(br.payload ->> 'line', '')::int, br.fetched_at, br.id) as rows
    from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
    where ib.account_id = a.id and br.held_reason = 'before_opening' and br.transaction_id is null
      and (br.payload ->> 'date')::date >= v_opened
    group by ib.source
    order by ib.source
  loop
    -- the held copies go first: import_rows() keeps one held copy per key, so a row it holds
    -- again is written under the new batch instead of being lost with the old copy
    delete from public.bank_rows where id = any(g.ids);
    insert into public.import_batches (budget_id, account_id, source, file_name, created_by)
    values (a.budget_id, a.id, g.source, 'held before opening', private.actor())
    returning id into v_batch;
    v_res := public.import_rows(v_batch, jsonb_build_object('today', v_today, 'rows', g.rows), true);
    n_applied := n_applied + cardinality(g.ids);
    n_new := n_new + coalesce((v_res ->> 'new')::int, 0);
    n_dup := n_dup + coalesce((v_res ->> 'duplicate')::int, 0);
    n_matched := n_matched + coalesce((v_res ->> 'matched')::int, 0);
    n_held := n_held + coalesce((v_res ->> 'held')::int, 0);
    n_transfers := n_transfers + coalesce((v_res ->> 'transfers')::int, 0);
    v_sum := v_sum + coalesce((select sum(t.amount) from public.transactions t
                               where t.import_batch_id = v_batch and t.deleted_at is null), 0);
  end loop;

  if p_rebase and n_new > 0 then
    select t.id, t.amount, t.date into sb from public.transactions t
    where t.account_id = a.id and t.kind = 'starting_balance' and t.deleted_at is null
    order by t.date, t.created_at limit 1
    for update;
    if found then
      update public.transactions
      set amount = sb.amount - v_sum, date = least(sb.date, v_opened),
          deleted_at = case when sb.amount - v_sum = 0 then pg_catalog.now() end
      where id = sb.id;
      v_rebase := jsonb_build_object('starting_balance_id', sb.id, 'from', sb.amount, 'to', sb.amount - v_sum,
                                     'date', least(sb.date, v_opened));
    elsif v_sum <> 0 then
      v_rebase := jsonb_build_object(
        'starting_balance_id', private.write_system_row(a.budget_id, a.id, v_opened, 'Starting Balance', -v_sum, null,
                                                        'starting_balance', 'cleared',
                                                        case when a.on_budget then private.inflow_category(a.budget_id) end),
        'from', 0, 'to', -v_sum, 'date', v_opened);
    end if;
  end if;

  perform private.try_sync_alerts(array['held_rows'], a.budget_id, null, v_today);
  select * into h from private.held_before_opening(a.id, v_opened);
  return jsonb_build_object('account_id', a.id, 'applied', n_applied, 'new', n_new, 'duplicate', n_dup,
                            'matched', n_matched, 'held', n_held, 'transfers', n_transfers, 'sum', v_sum,
                            'rebase', v_rebase, 'held_waiting', h.waiting, 'held_waiting_from', h.waiting_from);
end $$;
comment on function public.apply_account_held_rows(uuid, boolean) is
  'Import the rows an import held because they were dated before the account opened and that now fall on or after its opening date (after update_account moved it earlier), through import_rows() again. p_rebase: the starting balance loses their sum and moves to the opening date, so the account''s balance stays (rules §7); otherwise they add to it. Returns {account_id, applied, new, duplicate, matched, held, transfers, sum, rebase {starting_balance_id, from, to, date} or null, held_waiting, held_waiting_from}. The app only; audited.';

revoke all on function public.update_account(uuid, text, text, date), public.apply_account_held_rows(uuid, boolean) from public;
grant execute on function public.update_account(uuid, text, text, date), public.apply_account_held_rows(uuid, boolean)
  to authenticated;
