-- Routine sync and "Sync now" (docs/bank-sync.md §2, §8; data-model.md §2, §4). M3b.
--
-- * The run's lease ends three minutes after its holder's last write: eb_run_resume() (the
--   takeover), eb_run_checkpoint() and every write under the lease (private.eb_leased_run())
--   move lease_expires_at on; reap_stale_runs() (previous migration) ends runs nobody holds.
-- * eb_sync_begin() (eb-sync, pg_cron at 06:00, 12:00 and 18:00 UTC): one eb-sync run per
--   active or expiring connection with a live session and no run already running, without PSU
--   details (a background fetch); each bank account with a uid gets date_from = the later of
--   last_booked_date − 7 days and today − 89 days. eb-sync hands each run to its own
--   eb-sync-worker invocation.
-- * eb_sync_now_begin() (eb-sync-now, the owner from the app): the same run as job eb-sync-now
--   with the owner's IP address and user agent, refused for anyone but the owner, for a
--   connection without a live session, within 10 minutes of the last eb-sync-now run of that
--   connection, and while another run of the connection is running. Refusals are results
--   ({refused, ...}), not errors, so the function can answer 403, 409 or 429.
-- * eb_import_rows() gains p_fetch {window_from, booked_through}: the pull's fetch of the
--   account. With it a page leaves last_booked_date alone and the account's last call (the
--   pending rows, p_replace_pending) advances it to booked_through, so a fetch stopped half way
--   (a rate limit on a later page) never moves date_from past rows it did not fetch; that last
--   call also passes the window to import_rows() for step 4's misses. Without p_fetch it
--   behaves as in M3a (every page advances last_booked_date).
-- * sync_health(p_budget): the M3b acceptance query, read only for the budget's members:
--   (account, date, amount) groups with more than one live row, and rows that more than one
--   Enable Banking reference points to.

-- 1. The lease's end ------------------------------------------------------------------------------------

create or replace function private.eb_leased_run(p_run uuid, p_lease text) returns public.sync_runs
language plpgsql set search_path = '' as $$
declare
  r public.sync_runs;
begin
  update public.sync_runs x set lease_expires_at = pg_catalog.now() + interval '3 minutes'
  where x.id = p_run and x.status = 'running' and p_lease is not null and x.state ->> 'lease' = p_lease
  returning x.* into r;
  if not found then
    raise exception 'run % is not running under this lease', p_run using errcode = '55000';
  end if;
  return r;
end $$;

create or replace function public.eb_run_resume(p_run uuid, p_state jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  update public.sync_runs x
  set state = x.state || jsonb_build_object('lease', pg_catalog.gen_random_uuid()),
      lease_expires_at = pg_catalog.now() + interval '3 minutes'
  where x.id = p_run and x.status = 'running' and x.state = p_state
  returning x.id, x.job, x.connection_id, x.hop, x.state into r;
  if not found then
    return null;  -- finished, or another invocation already continued from this state
  end if;
  perform pg_catalog.set_config('app.job', r.job, true);
  return jsonb_build_object('run_id', r.id, 'job', r.job, 'hop', r.hop, 'state', r.state, 'connection',
    (select jsonb_build_object('connection_id', c.id, 'session_id', c.session_id, 'eb_application_id', c.eb_application_id,
                               'key_secret_name', c.key_secret_name, 'aspsp_name', c.aspsp_name)
     from public.bank_connections c where c.id = r.connection_id));
end $$;

create or replace function public.eb_run_checkpoint(p_run uuid, p_state jsonb, p_handoff boolean default false) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r record;
begin
  update public.sync_runs x
  set state = p_state, hop = x.hop + case when p_handoff then 1 else 0 end,
      lease_expires_at = pg_catalog.now() + interval '3 minutes'
  where x.id = p_run and x.status = 'running' and x.state ->> 'lease' is not distinct from p_state ->> 'lease'
  returning x.hop, x.job into r;
  if not found then
    raise exception 'run % is not running under this lease', p_run using errcode = '55000';
  end if;
  if p_handoff and r.hop > 20 then
    perform pg_catalog.set_config('app.job', r.job, true);
    update public.sync_runs set status = 'error', error_code = 'too_many_hops', finished_at = pg_catalog.now()
    where id = p_run;
    return jsonb_build_object('hop', r.hop, 'status', 'error');
  end if;
  return jsonb_build_object('hop', r.hop, 'status', 'running');
end $$;

-- 2. Starting runs ----------------------------------------------------------------------------------------

-- A routine run's accounts: every bank account of the connection with a uid, and its date_from.
create function private.eb_run_accounts(p_connection uuid, p_today date) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', ba.id, 'uid', ba.eb_account_uid, 'hash', ba.identification_hash,
           'date_from', to_char(greatest(ba.last_booked_date - 7, p_today - 89), 'YYYY-MM-DD'))
         order by ba.name nulls last, ba.id), '[]')
  from public.bank_accounts ba
  where ba.connection_id = p_connection and ba.eb_account_uid is not null $$;

create function public.eb_sync_begin(p_today date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  c record;
  v_state jsonb;
  v_run uuid;
  v_runs jsonb := '[]';
  v_busy int := 0;
begin
  perform pg_catalog.set_config('app.job', 'eb-sync', true);
  for c in
    select x.id from public.bank_connections x
    where x.status in ('active', 'expiring') and x.session_id is not null
      and (x.valid_until is null or x.valid_until > pg_catalog.now())
    order by x.created_at, x.id
    for update of x
  loop
    if exists (select 1 from public.sync_runs r where r.connection_id = c.id and r.status = 'running') then
      v_busy := v_busy + 1;  -- one pull at a time per connection; the next slot catches up
      continue;
    end if;
    v_state := jsonb_build_object('v', 1, 'psu', null, 'accounts', private.eb_run_accounts(c.id, v_today));
    insert into public.sync_runs (job, connection_id, state) values ('eb-sync', c.id, v_state) returning id into v_run;
    v_runs := v_runs || jsonb_build_array(jsonb_build_object('run_id', v_run, 'connection_id', c.id, 'state', v_state));
  end loop;
  return jsonb_build_object('runs', v_runs, 'busy', v_busy);
end $$;
comment on function public.eb_sync_begin(date) is
  'eb-sync (bank-sync.md §8): an eb-sync run, without PSU details, for every active or expiring connection with a live session and no running run; each bank account with a uid fetches from greatest(last_booked_date − 7, today − 89). Returns {runs: [{run_id, connection_id, state}], busy}. Service role only.';

create function public.eb_sync_now_begin(p_connection uuid, p_user uuid, p_psu jsonb, p_today date default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  c record;
  v_last timestamptz;
  v_running uuid;
  v_state jsonb;
  v_run uuid;
begin
  perform pg_catalog.set_config('app.job', 'eb-sync-now', true);
  select x.id, x.owner_user_id, x.status, x.session_id, x.valid_until into c
  from public.bank_connections x where x.id = p_connection
  for update;
  if not found or c.owner_user_id is distinct from p_user then
    return jsonb_build_object('refused', 'not_owner');
  end if;
  if c.status not in ('active', 'expiring') or c.session_id is null
     or (c.valid_until is not null and c.valid_until <= pg_catalog.now()) then
    return jsonb_build_object('refused', 'not_active', 'status', c.status);
  end if;
  select max(r.started_at) into v_last from public.sync_runs r
  where r.connection_id = p_connection and r.job = 'eb-sync-now' and r.started_at > pg_catalog.now() - interval '10 minutes';
  if v_last is not null then
    return jsonb_build_object('refused', 'cooldown',
      'retry_after', greatest(1, ceil(extract(epoch from v_last + interval '10 minutes' - pg_catalog.now())))::int);
  end if;
  select r.id into v_running from public.sync_runs r
  where r.connection_id = p_connection and r.status = 'running' order by r.started_at desc limit 1;
  if v_running is not null then
    return jsonb_build_object('refused', 'busy', 'run_id', v_running);
  end if;
  if jsonb_typeof(p_psu) is distinct from 'object' or coalesce(p_psu ->> 'ip', '') = ''
     or coalesce(p_psu ->> 'user_agent', '') = '' then
    raise exception 'a user-present fetch needs the user''s IP address and user agent' using errcode = '22023';
  end if;
  v_state := jsonb_build_object(
    'v', 1,
    'psu', jsonb_build_object('ip', left(p_psu ->> 'ip', 64), 'user_agent', left(p_psu ->> 'user_agent', 400)),
    'accounts', private.eb_run_accounts(p_connection, v_today));
  insert into public.sync_runs (job, connection_id, triggered_by, state)
  values ('eb-sync-now', p_connection, p_user, v_state)
  returning id into v_run;
  return jsonb_build_object('run_id', v_run, 'state', v_state);
end $$;
comment on function public.eb_sync_now_begin(uuid, uuid, jsonb, date) is
  'eb-sync-now (bank-sync.md §8 "Sync now"): for the connection''s owner, an eb-sync-now run with their IP address and user agent (PSU headers: user-present, outside the four daily background fetches) and the same date_from as eb-sync. Refusals are results: {refused: not_owner | not_active | cooldown (retry_after seconds; one per 10 minutes) | busy (run_id of the running run)}. Service role only.';

-- 3. A page, and the account's last call ----------------------------------------------------------------

drop function public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean);

create function public.eb_import_rows(p_run uuid, p_lease text, p_bank_account uuid, p_rows jsonb,
                                      p_today date default null, p_replace_pending boolean default false,
                                      p_fetch jsonb default null)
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
  v_complete boolean;
  v_window_from date;
  v_through date;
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
  if p_fetch is not null and jsonb_typeof(p_fetch) <> 'object' then
    raise exception 'p_fetch must be {window_from, booked_through}' using errcode = '22023';
  end if;
  v_complete := coalesce(p_replace_pending, false) and p_fetch is not null;
  v_window_from := nullif(p_fetch ->> 'window_from', '')::date;
  v_through := nullif(p_fetch ->> 'booked_through', '')::date;
  perform pg_catalog.set_config('app.job', r.job, true);
  v_rows := jsonb_array_length(p_rows);

  if p_replace_pending then
    -- the fetch's pending rows are the bank's whole pending list: older held ones are gone or booked
    delete from public.bank_rows br
    where br.bank_account_id = p_bank_account and br.held_reason = 'unmapped' and br.transaction_id is null
      and br.bank_status = 'pending';
  end if;

  if p_fetch is null then
    -- M3a's callers: every page advances last_booked_date
    update public.bank_accounts x
    set last_booked_date = greatest(x.last_booked_date, (select max((e ->> 'date')::date) from jsonb_array_elements(p_rows) e
                                                         where e ->> 'status' = 'booked'))
    where x.id = p_bank_account and exists (select 1 from jsonb_array_elements(p_rows) e where e ->> 'status' = 'booked');
  elsif v_complete and v_through is not null then
    -- the account's fetch is complete: date_from may move on
    update public.bank_accounts x set last_booked_date = greatest(x.last_booked_date, v_through)
    where x.id = p_bank_account;
  end if;

  if v_rows = 0 then
    if v_complete and ba.account_id is not null then
      perform private.mark_pending_missed(ba.account_id, '{}', null, v_window_from,
                                          coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date));
      perform private.try_sync_alerts(array['pending_stale'], ba.budget_id, null, p_today);
    end if;
    return jsonb_build_object('mapped', ba.account_id is not null, 'rows', 0, 'new', 0, 'pending', 0, 'duplicate', 0,
                              'matched', 0, 'held', 0);
  end if;

  if ba.account_id is not null then
    begin  -- a savepoint: a page the account cannot take yet waits for apply_held_rows()
      insert into public.import_batches (budget_id, account_id, source, created_by)
      values (ba.budget_id, ba.account_id, 'enable_banking', private.actor())
      returning id into v_batch;
      v_res := public.import_rows(v_batch,
        jsonb_build_object('rows', p_rows, 'today', p_today)
          || case when v_complete then jsonb_build_object('pending_window', jsonb_build_object('from', v_window_from))
                  else '{}' end,
        true);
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
      if v_complete then
        perform private.try_sync_alerts(array['pending_stale'], ba.budget_id, null, p_today);
      end if;
      return jsonb_build_object('mapped', true) || v_res;
    end if;
  end if;

  v_n := private.eb_hold_rows(p_bank_account, p_rows);
  update public.sync_runs set rows_held = rows_held + v_n where id = p_run;
  return jsonb_build_object('mapped', ba.account_id is not null, 'rows', v_rows, 'new', 0, 'pending', 0,
                            'duplicate', v_rows - v_n, 'matched', 0, 'held', v_n)
         || case when v_error is not null then jsonb_build_object('error', v_error) else '{}' end;
end $$;
comment on function public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean, jsonb) is
  'eb-sync-worker: one page (≤ 500 rows) for one bank account of the run''s connection, under the run''s lease: through import_rows() into the mapped account (an enable_banking batch), or held in bank_rows (unmapped) once per key until the owner maps it, or held with the error when import_rows() refuses the page. p_replace_pending: these are the fetch''s pending rows, replacing the held ones. p_fetch {window_from, booked_through}: pages leave last_booked_date alone and the last call (p_replace_pending) advances it to booked_through and counts step 4''s misses for the window. Adds the counts to the run. Service role only.';

-- 4. The duplicate guard ---------------------------------------------------------------------------------

create function public.sync_health(p_budget uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_dups jsonb;
  v_multi jsonb;
begin
  perform private.require_member(p_budget);
  select coalesce(jsonb_agg(d order by d ->> 'date' desc, d ->> 'account_name'), '[]') into v_dups
  from (select jsonb_build_object('account_id', t.account_id, 'account_name', a.name, 'date', t.date, 'amount', t.amount,
                                  'count', count(*), 'transaction_ids', jsonb_agg(t.id order by t.created_at, t.id),
                                  'sources', jsonb_agg(distinct t.import_source)) as d
        from public.transactions t join public.accounts a on a.id = t.account_id
        where t.budget_id = p_budget and t.deleted_at is null
        group by t.account_id, a.name, t.date, t.amount
        having count(*) > 1
        order by t.date desc
        limit 100) x;
  with refs as (
    select t.id, t.account_id, t.bank_reference as ref
    from public.transactions t
    where t.budget_id = p_budget and t.deleted_at is null and t.bank_reference like 'eb:%'
    union
    -- a waiting bank row resolved into this row under another reference
    select br.transaction_id, ib.account_id, br.payload ->> 'key'
    from public.bank_rows br join public.import_batches ib on ib.id = br.import_batch_id
    join public.transactions t on t.id = br.transaction_id and t.deleted_at is null
    where ib.budget_id = p_budget and br.payload ->> 'key' like 'eb:%'
    union
    -- the bank's own entry_reference of the row as last received
    select t.id, t.account_id, 'eb:' || ba.identification_hash || ':' || (t.source_ref #>> '{raw,entry_reference}')
    from public.transactions t join public.bank_accounts ba on ba.account_id = t.account_id
    where t.budget_id = p_budget and t.deleted_at is null and t.bank_reference like 'eb:%'
      and nullif(t.source_ref #>> '{raw,entry_reference}', '') is not null
  )
  select coalesce(jsonb_agg(m order by m ->> 'transaction_id'), '[]') into v_multi
  from (select jsonb_build_object('transaction_id', r.id, 'account_id', r.account_id,
                                  'references', jsonb_agg(r.ref order by r.ref)) as m
        from refs r
        group by r.id, r.account_id
        having count(distinct r.ref) > 1
        limit 100) x;
  return jsonb_build_object('budget_id', p_budget,
                            'budget_name', (select b.name from public.budgets b where b.id = p_budget),
                            'duplicates', v_dups, 'two_bank_ids', v_multi,
                            'duplicate_count', jsonb_array_length(v_dups), 'two_bank_id_count', jsonb_array_length(v_multi));
end $$;
comment on function public.sync_health(uuid) is
  'The M3b duplicate guard for one of your budgets: duplicates, the (account, date, amount) groups with more than one live row (a legitimate pair, two coffees on a day, shows too: look at sources and the rows), and two_bank_ids, rows that more than one Enable Banking reference points to (a waiting row resolved into it under another reference, or a bank entry_reference that disagrees with its reference). At most 100 of each. Read only.';

-- 5. Grants -------------------------------------------------------------------------------------------

revoke all on function private.eb_run_accounts(uuid, date) from public;
revoke all on function public.eb_sync_begin(date), public.eb_sync_now_begin(uuid, uuid, jsonb, date),
  public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean, jsonb), public.sync_health(uuid)
  from public, anon, authenticated;
grant execute on function public.eb_sync_begin(date), public.eb_sync_now_begin(uuid, uuid, jsonb, date),
  public.eb_import_rows(uuid, text, uuid, jsonb, date, boolean, jsonb)
  to service_role;
grant execute on function public.sync_health(uuid) to authenticated, claude_reader;
