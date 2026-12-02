-- pglite: skip
-- The nightly run of scheduled transactions (docs/data-model.md §4 "Scheduled transactions";
-- bank-sync.md §10): pg_cron runs plain SQL, private.run_scheduled() with today's Europe/Dublin
-- date. pg_cron's times are UTC, so it runs twice: at 23:10 UTC, which is 00:10 in Dublin in
-- summer (IST), and at 00:10 UTC, which is 00:10 in winter (GMT). The other run of each night
-- finds nothing new to enter, since every occurrence entered has moved its schedule on. PGlite has
-- no pg_cron, so the test harness skips this file; cron schedules only (CLAUDE.md Conventions).
-- cron.schedule() with a job name replaces that job, so a re-run is safe.
select cron.schedule(
  'scheduled-transactions-2310',
  '10 23 * * *',
  $$select private.run_scheduled((pg_catalog.now() at time zone 'Europe/Dublin')::date)$$
);

select cron.schedule(
  'scheduled-transactions-0010',
  '10 0 * * *',
  $$select private.run_scheduled((pg_catalog.now() at time zone 'Europe/Dublin')::date)$$
);
