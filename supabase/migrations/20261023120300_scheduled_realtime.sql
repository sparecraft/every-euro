-- pglite: skip
-- Realtime for scheduled transactions (docs/data-model.md §1 decision 10, §6; §4 "Scheduled
-- transactions"): the other phone's new, edited, entered or skipped schedules refresh the
-- Scheduled page and the registers' Upcoming rows. The app subscribes on a channel of its own
-- (scheduled:<budget>), so a database without this table never disturbs the budget's channel.
-- Rows the nightly run enters are transactions, which the budget's channel already carries.
-- Replica identity full is in migration 20261023120000; PGlite has no logical replication, so
-- the test harness skips this file; publication statements only (CLAUDE.md Conventions).
do $$
begin
  if not exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  if not exists (select 1 from pg_catalog.pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'scheduled_transactions') then
    alter publication supabase_realtime add table public.scheduled_transactions;
  end if;
end $$;
