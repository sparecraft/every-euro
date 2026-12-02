-- pglite: skip
-- Scheduled jobs (docs/bank-sync.md §2, §10; AGENTS.md decision 1): pg_cron runs plain SQL
-- (month-cache, 02:00 UTC) and calls the fx-rates Edge Function through pg_net (16:30 UTC,
-- after the ECB publishes at about 16:00 CET). PGlite has neither extension, so the test
-- harness skips this file; cron schedules, Vault reads and the extensions' grants only
-- (CLAUDE.md Conventions).
--
-- The function's address and the cron secret come from Vault at run time, never from this
-- file: 'project_url' (https://<project-ref>.supabase.co) and 'cron_secret' (the same
-- value as the Edge Function secret CRON_SECRET, set by scripts/setup.ts vault). Until both are stored the
-- fx-rates job runs and fails harmlessly (a null URL); the function itself refuses any call
-- without the secret. The request is the shape of Supabase's "Scheduling Edge Functions"
-- guide; the function is deployed with verify_jwt = false, so the cron secret header is the
-- only credential. cron.schedule() with a job name replaces that job, so a re-run is safe.
select cron.schedule(
  'month-cache',
  '0 2 * * *',
  $$select private.refresh_month_summary_cache()$$
);

select cron.schedule(
  'fx-rates',
  '30 16 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/fx-rates',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  ) as request_id;
  $$
);

-- data-model.md §3: no app role uses cron or net. Supabase's extension hooks may have granted
-- net to anon and authenticated as another role (supabase_admin); postgres cannot revoke a
-- grant it did not make, and Postgres then only warns, so the result is checked afterwards and
-- a warning shows in the db push output (SETUP.md "Core setup" repeats the check).
do $$
declare
  v_open text;
begin
  begin
    revoke all on schema net from public, anon, authenticated, claude_reader;
    revoke all on all functions in schema net from public, anon, authenticated, claude_reader;
    revoke all on all tables in schema net from public, anon, authenticated, claude_reader;
    revoke all on all sequences in schema net from public, anon, authenticated, claude_reader;
    revoke all on schema cron from public, anon, authenticated, claude_reader;
  exception when insufficient_privilege then
    raise notice 'could not revoke every net/cron grant from public, anon, authenticated and claude_reader: %', sqlerrm;
  end;
  select string_agg(r.role, ', ') into v_open
  from (values ('anon'), ('authenticated'), ('claude_reader')) r(role)
  where pg_catalog.has_schema_privilege(r.role, 'net', 'usage')
    and exists (select 1 from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
                where n.nspname = 'net' and pg_catalog.has_function_privilege(r.role, p.oid, 'execute'));
  if v_open is not null then
    raise warning 'role(s) % can still call net functions; ask Supabase support or revoke as supabase_admin', v_open;
  end if;
end $$;
