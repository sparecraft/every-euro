-- pglite: skip
-- M3b schedules (docs/bank-sync.md §8–§10; AGENTS.md decisions 1, 12): pg_cron calls eb-sync
-- through pg_net at 06:00, 12:00 and 18:00 UTC (three of the four background fetches a day per
-- account; the fourth is headroom) and alerts-check daily at 07:00 UTC, and runs the stale-run
-- reaper as plain SQL every 15 minutes. PGlite has neither extension, so the test harness skips
-- this file; cron schedules and Vault reads only (CLAUDE.md Conventions).
--
-- As for fx-rates (migration 20261022030500): the address and the cron secret come from Vault at
-- run time, names 'project_url' and 'cron_secret' (SETUP.md "Core setup", setup.ts vault); until both are stored the
-- calls fail harmlessly, and each function refuses a call without the secret. eb-sync answers
-- 202 at once and fans out to eb-sync-worker; alerts-check answers when run_alerts_check() is
-- done. cron.schedule() with a job name replaces that job, so a re-run is safe.
select cron.schedule(
  'eb-sync',
  '0 6,12,18 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/eb-sync',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  ) as request_id;
  $$
);

select cron.schedule(
  'alerts-check',
  '0 7 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/alerts-check',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000
  ) as request_id;
  $$
);

select cron.schedule(
  'reap-stale-runs',
  '*/15 * * * *',
  $$select public.reap_stale_runs()$$
);
