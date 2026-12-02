-- pglite: skip
-- Realtime (docs/data-model.md §1 decision 10, §6): postgres_changes on assignments,
-- transactions, transaction_lines, sync_runs and alerts, delivered under each subscriber's
-- row-level security (replica identity full: previous migration). The app subscribes per
-- budget with a budget_id filter and refetches at most once a second. Supabase creates the
-- supabase_realtime publication; adding a table twice is an error, so each is added only
-- if missing and the migration can be re-run. PGlite has no logical replication, so the
-- test harness skips this file; publication statements only (CLAUDE.md Conventions).
do $$
declare
  t text;
begin
  if not exists (select 1 from pg_catalog.pg_publication where pubname = 'supabase_realtime') then
    create publication supabase_realtime;
  end if;
  foreach t in array array['assignments', 'transactions', 'transaction_lines', 'sync_runs', 'alerts'] loop
    if not exists (select 1 from pg_catalog.pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
