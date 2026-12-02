# Research notes

Facts the plan depends on, checked on **2026-10-21** unless a bullet says otherwise. Tags:
**VERIFIED** = read on a primary source (vendor docs, terms, API spec, bank page);
**LIKELY** = secondary source or inferred; **UNVERIFIED** = could not confirm. Each section
ends with "What this means for us", which is the part later sessions should act on.
Re-check anything older than six months before relying on it for a new decision.

## 1. Enable Banking restricted production mode

Sources: Terms of Service (updated 2026-01-09) https://enablebanking.com/terms/, Control Panel
guide https://enablebanking.com/docs/api/control-panel/, linked accounts
https://enablebanking.com/docs/api/linked-accounts/, FAQ https://enablebanking.com/docs/faq/,
OpenAPI spec https://enablebanking.com/docs/api/reference/enablebanking-api.yaml. Checked 2026-10-21.

- **Free.** "Use of the Control Panel and the API under these Terms is free of charge."
  Production use is "limited to Linked Accounts and is available solely for evaluation
  purposes or for the personal use of private individuals." The public pricing page is gone
  (404), so free use rests on the Terms. Personal use has no deactivation clause. [VERIFIED]
- **Mechanism.** Anyone can go through the bank authorisation flow, but the API strips every
  account that was not linked in the Control Panel. Linking does not authorise anything; the
  app still runs the normal auth flow. The linked-account cap "may be limited", number
  unpublished. [VERIFIED; cap UNVERIFIED]
- **Whose accounts.** The Terms forbid "accessing account information that does not belong
  to the Control Panel user who associated the Linked Accounts". So one member must not link
  another member's accounts. Each member registering their own Enable Banking account and their
  own application is unambiguously allowed: sign-up is email-only, no company or contract, and
  the terms/privacy links are not checked for restricted apps. Applications can be shared
  between Control Panel users, but whether a shared user can link their accounts to it is
  UNVERIFIED, so we don't rely on it. [VERIFIED]
- **Joint account.** The FAQ explicitly contemplates "co-owned accounts ... authorised by
  several different people"; AIB says "each account holder can give a TPP access"; Bank of
  Ireland treats one holder's request "as if both of you have made the request"; Revolut's
  joint-account terms are silent. A joint account held by a member can sync through
  that member's own connection, which fits the wording. [VERIFIED]
- **Auth.** RS256 JWT signed with the application's private key: `kid` = application id,
  `iss` = enablebanking.com, `aud` = api.enablebanking.com, `iat`, `exp`, max lifetime 24 h;
  a fresh token per request is fine. Flow: `POST /auth` (access.valid_until, aspsp
  name+country, state, whitelisted redirect_url, psu_type personal) → send user to the URL →
  bank returns to the redirect with `?code=…&state=…` → `POST /sessions {code}` → session_id
  and accounts (session-specific `uid`, stable `identification_hash`). Data:
  `GET /accounts/{uid}/balances` and `/transactions` (date_from, date_to, continuation_key,
  strategy `default` or `longest`). Transaction status is `BOOK` or `PDNG` (not PEND). [VERIFIED]
- **Sandbox.** A free Mock ASPSP exists for every country with data entered in the Control
  Panel or imported as JSON; no Irish bank sandbox is reachable through Enable Banking. [VERIFIED]
- **Obligations.** Keep private keys secure; no retention rules imposed; Enable Banking
  stores no account data, only tokens and consent ids; its liability is capped at EUR 100. [VERIFIED]

## 2. PSD2 limits: consent, history, rate limits

- **Consent length** is `now + maximum_consent_validity` per bank; "for the majority of
  ASPSPs ... 180 days" (the RTS Article 10a ceiling). AIB 180, Bank of Ireland 180, Revolut
  180, **PTSB 90** ("Authorisation Grant Access Token is valid for 90 days",
  https://www.ptsb.ie/developer-portal/production/). Confirm with `GET /aspsps?country=IE`.
  [VERIFIED; PTSB-via-Enable-Banking LIKELY]
- **Renewal** is simply a new auth flow and may be started before expiry. Afterwards the
  session id and account uids change; match accounts by `identification_hash`. There is no
  expiry webhook; the app must track `valid_until` and handle `EXPIRED_SESSION` (401) at any
  time. Some banks allow one session per user, so an early renewal can kill the old one. [VERIFIED]
- **History.** Full history is "typically available only for a short period of time after
  the initial authorisation ... generally around one hour"; afterwards most banks limit
  access to the last 90 days. **Revolut: transactions older than 90 days only in the first
  5 minutes after consent** (https://developer.revolut.com/docs/guides/build-banking-apps/usage-and-limits/).
  PTSB: 12 months non-Visa, 6 months Visa, 3 months by default, pending = "up to last 5"
  POS transactions. The AIB connector rejects ranges over 90 days, so first fetches use
  `strategy=longest`. BOI depth unknown. [VERIFIED]
- **Rate limits.** RTS Article 36(5): at most 4 background fetches per 24 h per account when
  the user is not present. Enable Banking only surfaces it as HTTP 429
  `ASPSP_RATE_LIMIT_EXCEEDED`, keeps no quota counter, and advises waiting 6 hours. Revolut
  counts per account, per endpoint, per consent, and allows pagination bursts. Background
  jobs must send no PSU headers; a user-triggered fetch must send that user's real IP and
  user agent (a server IP is not accepted) and then doesn't count. [VERIFIED]
- **Identifiers for dedup.** `entry_reference` is unique and immutable per
  `identification_hash` and is the recommended key for booked rows; it is usually absent or
  unstable for pending rows, which "should be excluded when matching". `transaction_id` may
  change between fetches. PTSB references are synthetic, generated by Enable Banking.
  Revolut reportedly keeps the same id when a pending row books. Dates: `booking_date`,
  `value_date`, `transaction_date`. [VERIFIED; Revolut id stability LIKELY]
  Observed in use: a Revolut card pre-authorisation (EV charging) came as a pending
  row of the hold's amount and, after the charge ended, as a pending row of the smaller final
  amount with the same `entry_reference`, so Revolut keeps a pending row's reference when its
  amount changes [VERIFIED, one case]. The payment booked the next day under that same
  `entry_reference`, so the booked row keeps it too [VERIFIED, one case] (bank-sync.md §4 "Rows
  the app wrote meet the bank's").
- **Coverage.** AIB, Bank of Ireland and PTSB are listed for Ireland; Revolut appears as
  Revolut Bank UAB (Lithuania, cross-border) and works in practice. Wise is
  "enabled in all EEA countries" per the changelog but not under the Ireland filter. How
  Revolut sub-accounts (pockets, savings, joint, USD balances) are exposed is undocumented;
  community reports say pockets arrive as IBAN-less accounts and savings pockets may carry
  no transactions. Revolut credit cards appear only with in-app consent. Whether PTSB
  savings accounts come through is UNVERIFIED; the first real link is the test. [VERIFIED listing; LIKELY/UNVERIFIED sub-accounts]

**What this means for us**
- Each member registers their own Enable Banking account and a production application in
  restricted mode, generates the key in the browser, and links their own banks themselves.
  The app models one connection per application with an owner; every private key lives in
  Supabase Edge Function secrets (`EB_PRIVATE_KEY_<slot>_B64`). Every application whitelists
  the same redirect URL.
- **The callback must start the full-history pull immediately**, in the same request that
  exchanges the code, with `strategy=longest`, paging until no `continuation_key`. That is
  the only moment Revolut hands over more than 90 days.
- Routine sync: 3 background fetches per account per day, spaced about 6 hours apart,
  `date_from` = last booked date minus 7 days, no PSU headers. The fourth slot is kept for
  retries after a 429. A "Sync now" button sends the user's own PSU headers and is unlimited.
- Re-consent: per connection, `valid_until` from the session; banner to the connection's
  owner from 14 days before expiry, plus any `EXPIRED_SESSION` flips the connection to
  "needs re-consent". PTSB will ask roughly every 3 months, the others every 6.
- Dedup keys: booked rows by (`identification_hash`, `entry_reference`); pending rows
  matched heuristically and replaced when the booked row arrives. Details in bank-sync.md.
- The Mock ASPSP is enough to build and test M3 without a real bank.
- Not covered by the sources above and to be checked against the OpenAPI spec and the
  Mock ASPSP in M3: the full session error-code enum beyond `EXPIRED_SESSION` and the 429,
  the balance type names (`CLBD`, `ITBD`, `CLAV`), whether `strategy=longest` with no
  `date_from` is accepted by every Irish connector, and Supabase's `EdgeRuntime.waitUntil`
  behaviour under the free wall-clock limit.
- A USD e-money account: if it is a Revolut USD balance it may arrive through the member's
  Revolut consent as an extra account; if Wise, possibly via Enable Banking; otherwise CSV or
  manual.

## 3. Supabase free plan

Source unless noted: https://supabase.com/pricing and https://supabase.com/docs/guides/platform/billing-on-supabase, checked 2026-10-21.

- **Two active free projects per user, pooled across every organisation where you are Owner
  or Administrator.** A new free organisation does not add slots. Paused projects don't count.
  [VERIFIED] This contradicts the hope that a second org would help.
- Pausing: free projects pause after 7 days without "sufficient user database activity";
  "typically a few user requests to the database each day" is enough. Only dashboard visits
  and API calls are listed as activity. **pg_cron is not documented as keeping a project
  awake**, community reports conflict, and once paused the cron can't run anyway. [VERIFIED
  for the definition; UNVERIFIED for cron] https://supabase.com/docs/guides/platform/free-project-pausing
- Restore window after a pause: body text says 1 year, an image on the same page says 90
  days. Plan for 90. No backups on free; Supabase recommends `supabase db dump`. [VERIFIED]
  https://supabase.com/docs/guides/platform/upgrading-and-pausing
- Limits that matter: 500 MB database (read-only above that), 5 GB egress, 500k Edge
  Function invocations a month, 2 s CPU and 150 s wall-clock per function call, 50k monthly
  active users, 1-day log retention. pg_cron, pg_net and Vault have no stated plan
  restriction. [VERIFIED limits; LIKELY for extension availability]
  https://supabase.com/docs/guides/functions/limits
- Auth: sign-ups can be disabled ("only existing users can sign in"). Session time-boxing
  and inactivity timeouts are paid features; free sessions last until sign-out. Users can be
  pre-created server-side with `auth.admin.createUser({ email, password, email_confirm: true })`.
  **Built-in email sends 2 messages an hour and only to project team members**, so magic
  links or invites to members need custom SMTP. Sessions last indefinitely by default.
  [VERIFIED] https://supabase.com/docs/guides/auth/rate-limits, https://supabase.com/docs/guides/auth/users
- Direct database host is IPv6-only on free; the shared Supavisor pooler is IPv4 on every
  plan (session mode port 5432, transaction mode 6543). A custom role connects as
  `[ROLE].[PROJECT-REF]`. `postgres` and `service_role` bypass row-level security; a custom
  login role without `bypassrls` that doesn't own the tables is subject to it, and policies
  may use `current_user`. [VERIFIED] https://supabase.com/docs/guides/database/connecting-to-postgres,
  https://supabase.com/docs/guides/database/postgres/row-level-security
- The official Supabase MCP server authenticates as the Supabase account (OAuth) and runs
  SQL through the Management API; its `read_only=true` mode runs "as a read-only Postgres
  user", and the normal mode almost certainly bypasses RLS. **It cannot give two Claude Code
  users separate views of the data.** [VERIFIED auth model; LIKELY role]
  https://supabase.com/docs/guides/ai-tools/mcp
- Connection-string MCP for a restricted role: crystaldba/postgres-mcp with
  `--access-mode=restricted`. The reference `server-postgres` is archived (May 2025) and its
  read-only guard was bypassable; don't use it. [VERIFIED] https://github.com/crystaldba/postgres-mcp
- M5 (2026-10-22): `docs/db-guide.md` §8 pins postgres-mcp **0.3.0** (PyPI `postgres-mcp`, run
  with `uvx --from postgres-mcp==0.3.0 postgres-mcp`, connection string in `DATABASE_URI`, which
  libpq completes with `PGPASSWORD`). Restricted mode runs each statement read-only and checks
  the SQL first; whether that check lets calls to our own functions through is not known, so
  the guide sends function calls to the unrestricted server unless the §8.4 check passes.
  [UNVERIFIED: written without network access; check the latest release and its restricted-mode
  rules on PyPI and GitHub before the first setup, then record the date here]
- 2026-10-25, a first setup: postgres-mcp **0.3.0 no longer installs as published.** It
  pins `pglast==7.2.0` exactly, and PyPI has deleted 7.2.0 (of the 7.x line only 7.20 and 7.21
  remain, though GitHub lelit/pglast still tags v7.2 to v7.21, same author). Its
  `mcp[cli]>=1.5.0` now resolves to mcp 2.x, which removed `mcp.server.fastmcp`, so the server
  crashes on import. Fix: `uvx --overrides <file> --from postgres-mcp==0.3.0 postgres-mcp …` with
  the two lines `pglast==7.21` and `mcp[cli]>=1.5.0,<2` (db-guide §8.1 step 5). With it,
  restricted mode allows selects and refuses `update`, `drop` and calls to our functions, the
  read ones included (§8.4). The server's psycopg pool is hard-coded at min 1, max 5
  (`postgres_mcp/sql/sql_driver.py`) and opened two connections at start, hence the roles'
  connection limit 6. [VERIFIED on a Mac, 2026-10-25] A newer postgres-mcp release may
  fix the pins: re-check PyPI before the next member's setup or re-install, and drop the
  overrides if it does.
- Scheduling Edge Functions from pg_cron uses pg_net with secrets in Vault; pg_net's default
  request timeout is 2 s, so the function must return at once and do the work after.
  [VERIFIED] https://supabase.com/docs/guides/functions/schedule-functions

**What this means for us**
- **Free-plan limit: two active free projects per account**, counted across every organisation
  where the account is Owner or Administrator. An instance needs one; pausing or deleting an
  unused project frees a slot. Don't add other accounts as Owner or Administrator of your
  organisation.
- Keep-alive: a scheduled job (the Cloudflare Worker's cron, and a GitHub Actions schedule
  on a fork that sets it up) calls a tiny Supabase endpoint once a day. That is the only
  pattern grounded in Supabase's own wording. Normal daily app use adds to it.
- Login: one to four pre-created password accounts, sign-ups off, no email flows at all.
  Password resets are done by the instance owner from the dashboard. No SMTP service needed.
- Claude Code access: one Postgres role per person over the IPv4 pooler, RLS keyed on
  `session_user`, row-level security enabled but not forced (forced RLS makes the helper
  function recurse), views `security_invoker`. Writes only through a few `SECURITY DEFINER`
  functions. The Supabase MCP connector stays for
  schema and migration work by the instance owner only.
- Backups: Supabase Free has none; a monthly `pg_dump` to a private, encrypted location is the
  owner's job (SETUP.md "Backups").

## 4. Hosting: Cloudflare Workers free plan

Sources: https://developers.cloudflare.com/workers/platform/limits/,
https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/,
https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/,
https://developers.cloudflare.com/workers/static-assets/routing/advanced/html-handling/,
https://developers.cloudflare.com/workers/static-assets/headers/,
https://developers.cloudflare.com/workers/static-assets/binding/,
https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/,
https://developers.cloudflare.com/workers/wrangler/configuration/, checked 2026-10-26. How an
instance is configured and deployed: `docs/self-host.md`.

- **No deploy limit is documented, and requests for static files are free and unlimited.**
  Requests that run the Worker script count against 100,000 a day; over that they get an
  error. Cron triggers: 5 per account, 10 ms CPU a run. 20,000 files per version, 25 MiB
  each. [VERIFIED]
- `_headers` in the assets directory (100 rules, 2,000 characters a line) puts headers on
  the files Cloudflare serves, not on responses the Worker makes. [VERIFIED]
- `not_found_handling: "single-page-application"` with a Worker and a compatibility date of
  2025-04-01 or later: a page load that matches no file gets `index.html` without running the
  Worker; any other unmatched request runs it. `/privacy` serves `privacy.html`, and
  `/privacy.html` or `/index.html` answer 307, also through the `ASSETS` binding. [VERIFIED]
- `observability` is on by default for a new Worker; a deploy deletes vars that are not in
  the Wrangler config. `wrangler versions upload` gives a public Version URL without
  deploying, but not for a Worker that was never deployed. [VERIFIED] Whether crons skip an
  undeployed version is documented only for Previews. [LIKELY]
- The address is `<worker>.<account subdomain>.workers.dev`; changing the account subdomain
  in the dashboard changes every Worker's address. A custom domain on Workers needs its DNS
  on Cloudflare. [VERIFIED]

**What this means for us**
- Deploys are not rationed (`npm run deploy`). A household's traffic is negligible.
- Scheduling lives in two places on purpose: pg_cron inside Supabase runs the bank sync; the
  Worker's daily cron keeps the project awake. The Worker holds no secrets: the publishable
  key is in `instance.json`, and the Enable Banking keys live only in Supabase Edge Function
  secrets.
- Logs stay off (`observability.enabled: false`): the bank callback's address carries the
  bank's code and state (bank-sync.md §2).

## 5. iOS PWA

Source: WebKit blog posts, checked 2026-10-21 (https://webkit.org/blog/13878/, https://webkit.org/tracking-prevention/, https://webkit.org/blog/14403/, https://webkit.org/blog/17333/).

- Web Push works for Home Screen web apps since iOS 16.4, after a user gesture. [VERIFIED]
- Safari's 7-day storage purge exempts Home Screen web apps. Storage can still be evicted
  under pressure; keep the server authoritative and treat local caches as disposable. [VERIFIED]
- Since iOS 26 any site added to the Home Screen opens as a web app by default. [VERIFIED]

## 6. Bank CSV exports

No Irish bank publishes a column spec. Column facts below come from community importers
(Firefly III configs, bank2ynab, hledger, GitHub parsers); the trigger and scope facts come
from the banks. Checked 2026-10-21. **All four parsers must be validated against
anonymised samples (header line plus invented rows) from each bank**, and must select columns by header name.

| Bank | Columns (LIKELY unless noted) | Dates | Amounts | Pending | Source |
|---|---|---|---|---|---|
| Revolut | `Type, Product, Started Date, Completed Date, Description, Amount, Fee, Currency, State, Balance`; one file per currency | `YYYY-MM-DD HH:MM:SS` | signed `Amount`; `Fee` separate and **not** netted | included: `State` = PENDING or REVERTED with empty Completed Date and Balance [VERIFIED that statements include pending] | help.revolut.com statement pages; Firefly `ie/revolut`; bank2ynab |
| AIB | `Posted Account, Posted Transactions Date, Description1, Description2, Description3, Debit Amount, Credit Amount, Balance, Posted Currency, Transaction Type, Local Currency Amount, Local Currency` (three header generations exist) | `dd/mm/yyyy` | separate positive Debit/Credit; comma thousands inside quotes (`5,178.29`) | not included: export covers "two years ago up to the previous business day" [VERIFIED] | aib.ie historical-transactions FAQ; ezbookkeeping issue 84 |
| Bank of Ireland | `Date, Details, Debit, Credit, Balance`; desktop 365 only; no credit-card export [VERIFIED] | `dd/mm/yyyy` | separate positive Debit/Credit | unknown, assume posted only | bankofireland.com FAQ; hledger manual; Firefly `ie/boi` |
| PTSB | app and Open24 "download transactions" [VERIFIED] but no format published; only sample (2019): `"Date","Description","Money in (€)","Money out (€)","Balance (€)"`, fully quoted, malformed rows, Balance all 0 | `dd Mon yy` | separate in/out | Open24 lists authorised-not-debited items; export unknown | ptsb.ie app-updates page; jcolson/convert-to-quicken-csv |

Revolut's help pages list only "PDF or Excel" as statement types; the CSV format is
well-attested by parsers but not documented. The joint account uses the same statement flow
[VERIFIED]; identical columns UNVERIFIED.

**What this means for us**: the CSV importer is a per-bank adapter behind one normalised
record (date, amount, currency, payee text, memo, bank reference if any, pending flag).
Revolut CSV rows carry no stable id, so dedup against API rows uses (account, amount, date
±1 day, preferring the same normalised payee), see bank-sync.md. AIB CSVs never contain
pending rows, BOI's probably not; Revolut's do and import as uncleared.

## 7. Broker balances and FX rates

- **Trading 212** has an official beta API: `https://live.trading212.com/api/v0`, HTTP Basic
  with API key and secret generated in the app (Settings → API). `GET /equity/account/summary`
  returns `totalValue` and cash; 1 request per 5 s. Invest and Stocks ISA only. The API Terms
  (PDF) limit use to "your personal use ... and only for testing purposes", ban algorithmic
  trading and commercial services, and require written consent for apps used by other
  end-users. [VERIFIED] https://docs.trading212.com/api, https://www.trading212.com/legal-documentation/API-Terms_EN.pdf
- **Trade Republic** has no public API; the Irish customer agreement ties access to the app
  on one validated device. `pytr` is an unofficial client that impersonates the web app and
  can break at any time. The in-app CSV transaction export is the only official bulk export.
  [VERIFIED absence] https://github.com/pytr-org/pytr
- **ECB reference rates**: published about 16:00 CET on TARGET working days, "for
  information purposes only". Daily XML at
  `https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml`; history by date through
  the Data Portal, e.g. `EXR/D.USD.EUR.SP00.A?startPeriod=…&format=csvdata`. Free with
  attribution. [VERIFIED] https://data.ecb.europa.eu/help/api/data
- **Frankfurter** (`api.frankfurter.dev`) is free with no key, but v2's default rates are
  blended across many providers and differ from the ECB fix; use `/v2/providers/ecb/rates`.
  [VERIFIED] https://frankfurter.dev/docs/

**What this means for us**: Trading 212 balance sync is feasible as a personal, read-only
job (each person's own key, stored as a Supabase secret, one call a day). Brokers and loans
without an API stay manual. FX rates come straight from the ECB daily XML, cached in a table.

## 8. YNAB API, for the one-off migration

Spec v1.87.0 at https://api.ynab.com/papi/open_api_spec.yaml, checked 2026-10-21. All VERIFIED.

- Personal access token from Account Settings → Developer Settings; 200 requests an hour.
  Amounts are milliunits. Endpoints were renamed from `/budgets` to `/plans` in v1.79.0
  (March 2026); the old paths still work undocumented.
- **`GET /plans/{id}` is a full export in one call**: accounts, payees, category groups,
  categories, every month with per-category budgeted/activity/balance, all transactions and
  subtransactions. The `/transactions` endpoints **default `since_date` to one year ago**,
  so they must not be used for history without an explicit early date.
- Goal fields: `goal_type` TB, TBD, MF, NEED, DEBT; `goal_needs_whole_amount` true = "Set
  aside another", false = "Refill up to" (null on older NEED goals, computed as refill;
  2026-10-22); `goal_cadence` 0 none, 1 monthly, 2 weekly, 13
  yearly (times `goal_cadence_frequency`), 3–12 = every 2–11 months, 14 = every 2 years;
  `goal_day` = weekday for weekly (0 = Sunday); `goal_target_date` (replaces the deprecated
  `goal_target_month`); `goal_under_funded`, `goal_overall_funded`, `goal_months_to_budget`
  for parity checks.
- Transactions: `cleared` (cleared, uncleared, reconciled), `approved`, `transfer_account_id`,
  `transfer_transaction_id`, `import_id` = `YNAB:[milliunits]:[date]:[occurrence]`, `deleted`,
  `flag_color`, `debt_transaction_type`.
- Months: `income`, `budgeted`, `activity`, `to_be_budgeted`, `age_of_money`, plus per-category
  `budgeted`, `activity`, `balance`. These are the parity targets for the budget engine.
  `to_be_budgeted` is the leftover before later assignments are deducted (rules §2 `L`), not the
  Ready to Assign the screen shows (2026-10-22, a real plan).
- A transfer made from a split line comes with `transfer_transaction_id` null on both halves
  (2026-10-22, a real plan); the migration pairs them by accounts, amount and date.
- Account types: checking, savings, cash, creditCard, lineOfCredit, otherAsset,
  otherLiability, mortgage, autoLoan, studentLoan, personalLoan, medicalDebt, otherDebt, with `on_budget`.

**YNAB rules confirmed from support articles** (support.ynab.com, checked 2026-10-21; the
site is JS-rendered, article text sits in embedded JSON):
- RTA breakdown: left over from last month + inflows to Ready to Assign this month (new
  starting balances count) − cash overspending in the previous month − assigned this month −
  assigned in future. "Left over from last month" is defined as last month's RTA *plus* money
  that entered RTA earlier and was assigned to a future month, which means a past month's own
  figure already had that money deducted. Checked against real data on 2026-10-21: a shared plan's
  September and October 2026 show 0, another plan's November equals October minus October's
  overspending including uncategorised rows, and the Test plan's August 2023 figure matches
  only the rule "later assignments consume a month's leftover, never below zero, with later
  income not netted". That is budget-rules.md §2.
- Month rollover: positive available carries; cash overspending resets to zero and is
  deducted from next month's RTA; credit overspending is a different path we don't need.
- Reconciliation adjustments on cash accounts hit RTA; starting balances are "equity",
  categorised Inflow: Ready to Assign; working balance = cleared + uncleared and the plan is
  based on it; reconciled is permanent.
- Transfers between budget accounts need no category; transfers to tracking accounts require
  one. A split line may be a transfer.
- Refunds add to Available but don't count toward a target until the next period. "Set aside
  another" asks the full amount again; "Refill up to" only replaces what was spent or
  unassigned last period, and leftovers don't count until the new month. Weekly targets ask
  target × occurrences of the weekday. Yearly targets track money assigned across the whole
  period, not what is left in the category.

## 9. Open items to settle with real data

- Which Revolut sub-accounts (savings, pockets, joint, USD) Enable Banking returns, and
  whether PTSB savings accounts appear: look at the account list after the first sync.
- PTSB and Revolut joint-account CSV layouts: validate the parsers on anonymised samples.
- For a USD e-money account: whether its provider has any API or CSV route.
- Whether app traffic plus the daily heartbeat keeps the Supabase project awake; watch for
  the warning email in the first month.
