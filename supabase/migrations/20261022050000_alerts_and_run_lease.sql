-- Alerts, the run lease's expiry and the stale-run reaper (docs/bank-sync.md §4 step 4, §8, §9;
-- data-model.md §2 alerts and sync_runs). M3b.
--
-- * sync_runs.lease_expires_at: a run's lease (state.lease, M3a) now also has an end, three
--   minutes after the last write of the invocation holding it (an Edge Function lives at most
--   150 s; the worker hands over near 100 s). The next migration extends it on every leased
--   write. public.reap_stale_runs() (service role; pg_cron every 15 minutes and eb-sync at its
--   start) ends a running run whose lease ended more than 10 minutes ago as error
--   'lease_expired', and its PSU details leave the state with it. A run never taken over has
--   started_at + 3 minutes as its lease.
-- * transactions.pending_missed_at: the last fetch (once a Europe/Dublin day) whose window
--   covered a pending bank row's date and which did not list it; reset when a fetch lists it
--   again. A pending Enable Banking row is stale when that is 7 days or more after it was last
--   seen (bank-sync.md §4 step 4: "counting only fetches whose window covered its date"). The
--   next migration sets it.
-- * One open alert per (user, dedupe_key), resolved when its condition clears: the conditions
--   are private.alert_conditions(), and private.sync_alerts() raises the missing ones, updates
--   a changed message and resolves the rest, for some kinds and optionally one budget or one
--   connection. Dedupe keys: consent_expiring:<connection>, reconsent:<connection> (kind
--   needs_reconsent, as eb_run_finish raises it), sync_failed:<connection>, and
--   <kind>:<budget> for review_pile, held_rows, over_assigned, pending_stale and
--   possible_duplicate. unmapped_bank_account (the mapping) and history_gap (M3c) stay with
--   their own writers.
-- * public.run_alerts_check() (service role; the alerts-check Edge Function, daily 07:00 UTC):
--   the consent lifecycle (expiring 14 days before valid_until, needs_reconsent once it has
--   passed, active again after a re-consent), then every alert kind, as a sync_runs row of job
--   alerts-check.
-- * sync_failed is also kept current when a bank run ends (a deferred trigger, so it sees the
--   connection as the run's last statement left it): two finished runs in a row that were not
--   ok, or nothing ok for 24 hours, on an active or expiring connection. One 429 slot raises
--   nothing (bank-sync.md §8). Refreshes made inside another write (a run ending, an import) go
--   through private.try_sync_alerts(), which logs a warning instead of undoing that write.

-- 1. Columns ----------------------------------------------------------------------------------------

alter table public.sync_runs add column lease_expires_at timestamptz;
comment on column public.sync_runs.lease_expires_at is
  'When the lease of the invocation running this run ends unless it writes again (three minutes after its last write); reap_stale_runs() ends runs whose lease ended more than 10 minutes ago.';

alter table public.transactions add column pending_missed_at timestamptz;
comment on column public.transactions.pending_missed_at is
  'Pending bank rows: the last fetch whose window covered the row''s date and which did not list it (once a day); null once a fetch lists it again. Stale when 7 days or more after last_seen_at (bank-sync.md §4 step 4).';

-- 2. The reaper ---------------------------------------------------------------------------------------

create function public.reap_stale_runs() returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_n int;
begin
  perform pg_catalog.set_config('app.job', 'reaper', true);
  update public.sync_runs x
  set status = 'error', error_code = 'lease_expired', finished_at = pg_catalog.now(), state = x.state - 'psu'
  where x.status = 'running'
    and coalesce(x.lease_expires_at, x.started_at + interval '3 minutes') < pg_catalog.now() - interval '10 minutes';
  get diagnostics v_n = row_count;
  return v_n;
end $$;
comment on function public.reap_stale_runs() is
  'Ends every running sync_runs row whose lease ended more than 10 minutes ago (a crashed or killed invocation) as error lease_expired, dropping its PSU details; returns how many. pg_cron every 15 minutes, and eb-sync before it starts runs. Service role only.';

-- 3. Alert conditions ---------------------------------------------------------------------------------

-- What should be open now, for the kinds asked: rows (user_id, budget_id, kind, dedupe_key,
-- message), unique per (user_id, dedupe_key). p_budget limits the budget kinds to one budget
-- (and leaves out the connection kinds), p_connection the connection kinds to one connection
-- (and leaves out the budget kinds). Staging budgets (YNAB test loads) raise nothing.
create function private.alert_conditions(p_kinds text[], p_budget uuid, p_connection uuid, p_today date)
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
            and r.held_reason not in ('preview', 'possible_duplicate')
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

-- Raises what alert_conditions() wants open and is not, refreshes a changed message, and
-- resolves the open alerts of those kinds (in the scope) whose condition has cleared.
create function private.sync_alerts(p_kinds text[], p_budget uuid default null, p_connection uuid default null,
                                    p_today date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_raised int;
  v_updated int;
  v_resolved int;
begin
  with want as (
    select * from private.alert_conditions(p_kinds, p_budget, p_connection, v_today)
  ), up as (
    insert into public.alerts as a (user_id, budget_id, kind, message, dedupe_key)
    select w.user_id, w.budget_id, w.kind, w.message, w.dedupe_key from want w
    on conflict (user_id, dedupe_key) where resolved_at is null
    do update set message = excluded.message where a.message is distinct from excluded.message
    returning a.xmax = 0 as raised
  ), gone as (
    update public.alerts a set resolved_at = pg_catalog.now()
    where a.resolved_at is null and a.kind = any(p_kinds)
      and (p_budget is null or a.budget_id = p_budget)
      and (p_connection is null or (a.budget_id is null and right(a.dedupe_key, 36) = p_connection::text))
      and not exists (select 1 from want w where w.user_id = a.user_id and w.dedupe_key = a.dedupe_key)
    returning 1
  )
  select (select count(*) filter (where up.raised) from up), (select count(*) filter (where not up.raised) from up),
         (select count(*) from gone)
  into v_raised, v_updated, v_resolved;
  return jsonb_build_object('raised', v_raised, 'updated', v_updated, 'resolved', v_resolved);
end $$;

-- The same from inside another write (a run ending, an import): a failure to refresh alerts
-- is logged and never undoes that write; the daily check catches up.
create function private.try_sync_alerts(p_kinds text[], p_budget uuid default null, p_connection uuid default null,
                                        p_today date default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform private.sync_alerts(p_kinds, p_budget, p_connection, p_today);
exception when others then
  raise warning 'alerts % not refreshed: %', p_kinds, sqlerrm;
end $$;

-- 4. sync_failed when a bank run ends ------------------------------------------------------------------

create function private.sync_runs_finished() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.try_sync_alerts(array['sync_failed'], null, new.connection_id);
  return null;
end $$;
create constraint trigger sync_runs_finished after update of status on public.sync_runs
  deferrable initially deferred
  for each row when (old.status = 'running' and new.status <> 'running' and new.connection_id is not null)
  execute function private.sync_runs_finished();

-- 5. The daily check ------------------------------------------------------------------------------------

create function public.run_alerts_check(p_today date default null) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_today date := coalesce(p_today, (pg_catalog.now() at time zone 'Europe/Dublin')::date);
  v_run uuid;
  v_expired int;
  v_expiring int;
  v_renewed int;
  v_res jsonb;
begin
  perform pg_catalog.set_config('app.job', 'alerts-check', true);
  insert into public.sync_runs (job) values ('alerts-check') returning id into v_run;

  -- the consent lifecycle (bank-sync.md §9)
  update public.bank_connections set status = 'needs_reconsent', last_error_code = 'consent_expired'
  where status in ('active', 'expiring') and valid_until is not null and valid_until <= pg_catalog.now();
  get diagnostics v_expired = row_count;
  update public.bank_connections set status = 'expiring'
  where status = 'active' and valid_until is not null and valid_until <= pg_catalog.now() + interval '14 days';
  get diagnostics v_expiring = row_count;
  update public.bank_connections set status = 'active'
  where status = 'expiring' and (valid_until is null or valid_until > pg_catalog.now() + interval '14 days');
  get diagnostics v_renewed = row_count;

  v_res := private.sync_alerts(array['consent_expiring', 'needs_reconsent', 'sync_failed', 'review_pile', 'held_rows',
                                     'over_assigned', 'pending_stale', 'possible_duplicate'], null, null, v_today);
  update public.sync_runs
  set status = 'ok', finished_at = pg_catalog.now(), rows_new = (v_res ->> 'raised')::int,
      rows_updated = (v_res ->> 'updated')::int + (v_res ->> 'resolved')::int
  where id = v_run;
  return jsonb_build_object('run_id', v_run, 'today', v_today, 'expired', v_expired, 'expiring', v_expiring,
                            'renewed', v_renewed) || v_res;
end $$;
comment on function public.run_alerts_check(date) is
  'alerts-check (bank-sync.md §9), daily: connections expiring within 14 days become expiring, past valid_until needs_reconsent, renewed ones active again; then every alert kind is raised or resolved by its condition (consent_expiring, needs_reconsent, sync_failed, review_pile, held_rows, over_assigned, pending_stale, possible_duplicate). One sync_runs row (job alerts-check). Returns the counts. Service role only.';

-- 6. Grants ------------------------------------------------------------------------------------------

revoke all on function private.alert_conditions(text[], uuid, uuid, date), private.sync_alerts(text[], uuid, uuid, date),
  private.try_sync_alerts(text[], uuid, uuid, date), private.sync_runs_finished() from public;
revoke all on function public.reap_stale_runs(), public.run_alerts_check(date) from public, anon, authenticated;
grant execute on function public.reap_stale_runs(), public.run_alerts_check(date) to service_role;
