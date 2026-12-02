-- The nightly month summary for v_month_summary (docs/bank-sync.md §10 month-cache;
-- data-model.md §5): plain SQL that pg_cron runs at 02:00 UTC (the schedule is in the next
-- migration, which PGlite skips). Today is the Europe/Dublin date; the engine never reads the
-- clock itself, so the date is decided here. No grants: pg_cron runs it as postgres.
create function private.refresh_month_summary_cache() returns void
language sql security definer set search_path = '' as $$
  select private.refresh_month_summary_cache((pg_catalog.now() at time zone 'Europe/Dublin')::date) $$;
revoke all on function private.refresh_month_summary_cache() from public;
