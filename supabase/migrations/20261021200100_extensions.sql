-- pglite: skip
-- Extensions for the scheduled jobs: pg_cron runs them, pg_net calls the Edge Functions
-- (docs/bank-sync.md §8–§10, docs/research.md §3). PGlite has neither, so the test harness
-- skips this file. Statements as in Supabase's own docs; pg_cron always lives in schema cron.
-- data-model.md §3 wants no app-role grants on cron and net. Supabase's extension hooks
-- grant net to anon and authenticated as supabase_admin, which postgres may be unable to
-- revoke, so that clean-up is checked against the real database in M1c (the first cron job).
-- Neither schema is exposed through PostgREST in the meantime.
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
