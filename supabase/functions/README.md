# Edge Functions

One folder per function (`eb-auth-start`, `eb-callback`, `eb-sync-worker`, `eb-sync`, `eb-sync-now`, `eb-disconnect`, `fx-rates`, `broker-balances`, `alerts-check`; M1c and M3), each declared in `supabase/config.toml` with `verify_jwt = false`: every function checks its caller itself (docs/bank-sync.md §2). Each exports `handle(req, env, deps)` for the tests and serves itself only under Deno.

Shared code in `_shared/`:

| Module | What |
|---|---|
| `log.ts` | the only logger; allowlisted fields, nothing else (CI greps for stray `console.`) |
| `http.ts` | CORS for the app's addresses only (`instance.ts`, generated from `instance.json` by `scripts/instance.ts`), JSON replies, the callback URL, constant-time secret comparison, the cron-secret check, the browser's address (first `x-forwarded-for` hop) for PSU headers |
| `user-auth.ts` | the caller's Supabase access token, verified against the project's JWKS (HS256: asked of Auth); a password session's token is enough |
| `db.ts` | PostgREST RPC with the service-role key, created only after the caller check; every bank write is an `eb_*` SQL function |
| `eb-jwt.ts` | Enable Banking JWTs: RS256, `kid` = application id, from the base64 PKCS#8 key in the secret the connection names (`EB_*_B64` only) |
| `eb-client.ts` | `POST /auth`, `POST /sessions`, `DELETE /sessions/{id}` (M3c), `GET /aspsps`, `GET /accounts/{uid}/balances`, `GET /accounts/{uid}/transactions`; PSU headers when given; errors as `EbError` with the API's code and a kind |
| `eb-rows.ts` | bank transactions → normalised rows (`eb:` references, signed cents, dates), balance choice, IBAN masking |
| `eb-pull.ts` | a pull (initial, routine, Sync now): balances, pages (`strategy=longest`, or the account's `date_from`), checkpoints, the handoff to `eb-sync-worker` near 100 s; a 429 or bank-side error skips that account (run `partial`) |

M3a functions (request → response):

- `eb-auth-start`: `POST {connection_id}` with the user's bearer token → `{url, valid_until}`; 401/403 token, 404 not the caller's connection, 502 bank.
- `eb-callback`: `POST {code, state}` (no session) → `{run_id, accounts}`; 400 `state_invalid` on a used or expired nonce, 502 bank. The pull continues in `EdgeRuntime.waitUntil`, else in `eb-sync-worker`.
- `eb-sync-worker`: `POST {run_id, state}` with `x-cron-secret` → 202 `{run_id, hop}` once it has taken the run over; 409 `stale` when the state moved on.

M3b functions:

- `eb-sync`: `POST {}` with `x-cron-secret` (pg_cron 06:00, 12:00, 18:00 UTC) → 202 `{runs, busy, reaped}`. Reaps stale runs, starts one `eb-sync` run per active or expiring connection (no PSU headers; `date_from` = later of `last_booked_date − 7` and `today − 89`) and hands each to its own `eb-sync-worker` invocation.
- `eb-sync-now`: `POST {connection_id}` with the owner's bearer token → 202 `{run_id}`; 403 `not_owner`, 409 `not_active` or `busy` (with the running `run_id`), 429 `cooldown` with `retry_after` (one per 10 minutes), 400 `psu_unknown` without the caller's address. The owner's IP (first `x-forwarded-for` hop) and user agent go on every bank request.
- `alerts-check`: `POST {}` with `x-cron-secret` (pg_cron 07:00 UTC) → 200 with the counts of `run_alerts_check()`.

The schedules and the 15-minute `reap_stale_runs()` are in migration `20261022050300_sync_schedules.sql` (`-- pglite: skip`).

M3c (docs/bank-sync.md §9 "As built (M3c)"):

- `eb-callback` (changed): a callback for a connection that has had a session before is a renewal: `eb_store_session()` keeps the mappings, starts an `eb-reconsent` run (PSU headers; `date_from` = today − 89 for the feeds fetched before, `strategy=longest` for new ones), resolves `consent_expiring` and `needs_reconsent`, and raises `history_gap` when the old consent ended more than 89 days ago. The answer adds `renewed` and `history_gap` (`{from, to}` or null).
- `eb-disconnect`: `POST {connection_id}` with the owner's bearer token → 200 `{status: revoked | deleted, bank_session: closed | already_closed | none}`; 404 `not_found` (not the caller's), 502 with the bank's code when the session could not be closed (nothing changed). `eb_disconnect_begin()` gives the session, `DELETE /sessions/{id}` closes it (a session error or 404 counts as already closed), `eb_disconnect_finish()` revokes the connection (its feeds, mappings and rows stay; its runs end; its alerts are resolved), or deletes one that never connected.

`fx-rates` (M1c): ECB reference rates into `fx_rates` as micro-units. pg_cron calls it daily at
16:30 UTC through pg_net with header `x-cron-secret` (migration `20261022030500_schedules.sql`,
URL and secret from Vault names `project_url` and `cron_secret`); `POST ?backfill=1` (optionally
`&currencies=USD,GBP`) loads the ECB Data Portal series since 2022-01-01 for every currency an
account uses.

Tests (no network, no Deno in CI): `tests/fx-rates-function.test.ts` on `tests/fixtures/ecb/`;
`tests/eb-jwt.test.ts`, `tests/eb-client.test.ts` and `tests/eb-flow.test.ts` on
`tests/fixtures/enable-banking/`, the last driving connect → callback → pull → mapping →
re-consent through the handlers against PGlite (`engine/tests/bank-sync.test.ts` covers the SQL);
`tests/eb-sync.test.ts` drives eb-sync, eb-sync-now and alerts-check the same way
(`engine/tests/routine-sync.test.ts` covers their SQL); `tests/eb-connection-life.test.ts` drives a
renewal with a new feed, a history gap and eb-disconnect (`engine/tests/connection-life.test.ts`
covers their SQL, the owners' inserts and `v_connection_health()`).
Type-check locally: `deno check supabase/functions/*/index.ts`.

`broker-balances` (M6; docs/bank-sync.md §10 "As built (M6)"): `POST {}` with `x-cron-secret` (pg_cron
06:30 UTC, migration `20261022090300_broker_schedule.sql`, Vault names `project_url` and
`cron_secret`) → 200 `{run_id, links, ok, changed, errors, status}`. `broker_begin()` starts the run
(job `broker-balances`) and lists each Trading 212 link of an open off-budget account; per link the
key and secret come from the Edge Function secrets `<secret_prefix>_KEY` and `<secret_prefix>_SECRET`
(`T212_1` … `T212_4`, one per household slot; SETUP.md "Add-on 4"), `GET https://live.trading212.com/api/v0/equity/account/summary`
with Basic auth, 5 seconds between accounts (one request per 5 s), `totalValue` to cents, and
`broker_store_balance()` writes the difference as a balance adjustment only when the value changed.
A failure is a code on the link (`t212_credentials_missing`, `t212_unauthorised`, `t212_rate_limited`,
`t212_http_5xx`, `t212_unreachable`, `t212_currency_mismatch`, `t212_format`); the run ends ok,
partial or error. Tests: `tests/broker-balances-function.test.ts` on `tests/fixtures/trading212/`
(synthetic) against PGlite; `engine/tests/broker-links.test.ts` covers the SQL and the owners' links.
