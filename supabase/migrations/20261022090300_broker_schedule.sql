-- pglite: skip
-- M6 schedule (docs/bank-sync.md §10; AGENTS.md decision 1): pg_cron calls the broker-balances
-- Edge Function through pg_net daily at 06:30 UTC. PGlite has neither extension, so the test
-- harness skips this file; cron schedules and Vault reads only (CLAUDE.md Conventions).
--
-- As for fx-rates and eb-sync (migrations 20261022030500, 20261022050300): the address and the
-- cron secret come from Vault at run time, names 'project_url' and 'cron_secret' (SETUP.md "Core setup", setup.ts vault); the function refuses a call without the secret. It waits 5 seconds between Trading 212
-- accounts (one request per 5 seconds, research.md §7), so the request may take a while with
-- several links: 60 seconds. cron.schedule() with a job name replaces that job, so a re-run is
-- safe.
select cron.schedule(
  'broker-balances',
  '30 6 * * *',
  $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/broker-balances',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')
    ),
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  ) as request_id;
  $$
);
