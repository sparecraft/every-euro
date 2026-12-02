# Bank sync and imports

How transactions get in, stay unique, become clean, and keep flowing. Status: **v2,
2026-10-21**, after three independent reviews. Facts and limits are from research.md §1–§2
and §6–§8; items marked **(verify in M3)** are not covered there and get checked against the
OpenAPI spec or the Mock ASPSP before real consent.

## 1. One pipeline, four sources

Every source produces the same **normalised row**: account, `bank_date`, amount (native
cents), currency, `payee_raw`, `counterparty_key` (Enable Banking only, §5 "Payee identity"),
`merchant_category_code` (Enable Banking only, when the bank sends one; §6 "Categories from history"),
`bank_memo`, `bank_status` (pending or booked),
`bank_reference` (stable id if the source has one), `source_id` (YNAB or CSV id), and the
raw payload. Then one SQL procedure, `import_rows()`, runs the same steps for all of them:
hold → exact id → claim a pending twin → claim an unlinked twin → insert → payee clean-up →
auto-categorise → transfer match → flag for review. The procedure is `security definer`, like
every writer, and checks the caller's membership of the batch's budget itself (the app has
no direct write grant on transactions); Edge Functions call it with the service role after
their own checks and pass `app.job` for the audit actor.

| Source | Trigger | Caller | Stable id |
|---|---|---|---|
| Enable Banking API | pg_cron 3× daily; "Sync now"; initial pull after consent | Edge Functions | `entry_reference` for booked rows |
| CSV file | user picks a file in the app; parsed **in the browser** | the app, user token | none; synthesised |
| YNAB export | one-off migration script | the budget's owner, from their machine | YNAB transaction id |
| Manual entry | the app | user | none |

Broker balances (Trading 212) are not transactions; they update an off-budget balance
through the adjustment path (budget-rules.md §9).

## 2. Edge Functions: who may call what

All functions are deployed with `verify_jwt = false` and check for themselves; CORS allows
the app's address in `instance.json` (`appOrigin`) and, during a move, the addresses in
`formerOrigins` (docs/self-host.md), each answered with its own origin.

| Function | Caller proves | Then |
|---|---|---|
| `eb-auth-start` | user access token (`auth.getClaims`), and `bank_connections.owner_user_id` = that user | starts the consent flow |
| `eb-callback` | the single-use `state` nonce only (no session needed) | exchanges the code, starts the initial pull |
| `eb-sync-now` | user token; must be the connection's owner; server-side limit of one per 10 minutes from `sync_runs` | user-present fetch |
| `eb-disconnect` (M3c) | user token; must be the connection's owner | closes the bank session, then the connection is `revoked` (§9 "As built (M3c)") |
| `eb-sync`, `fx-rates`, `broker-balances`, `alerts-check` | header `x-cron-secret` = Edge Function secret `CRON_SECRET`, the same value stored in Vault for the pg_cron job | background work |
| `heartbeat()` (an RPC, not a function) | nothing; granted to `anon` | one row, harmless |

The service-role client is created only after the check passes. Functions log through a
restricted logger that accepts `{fn, run_id, connection_id, account_uid, status, count,
error_code}` and nothing else: no bodies, codes, session ids or states, because function
logs are kept a day and hold bank payloads otherwise. CI greps for stray `console.` calls.

Enable Banking JWTs are minted per invocation by one shared helper: RS256, `kid` =
application id, `iss` enablebanking.com, `aud` api.enablebanking.com, `iat`, `exp` = iat +
1 h. Keys are stored base64-encoded PKCS#8 (`EB_PRIVATE_KEY_1_B64`), imported with WebCrypto.

## 3. Connect and the first pull

1. **Start** (app, owner present): the app calls `eb-auth-start` with the connection id.
   The function writes a 32-byte random `auth_state` and a 15-minute expiry on the
   connection row, calls `POST /auth` with `access.valid_until = now + maximum_consent_validity`
   (from `GET /aspsps`), `psu_type personal`, the whitelisted redirect URL and `state`, and
   returns the bank URL. The app opens it.
2. **Callback.** iOS hands the bank's redirect to Safari, not to the installed app, so
   `/auth/callback` must work without a session. The page strips the query with
   `history.replaceState`, is served with `Referrer-Policy: no-referrer`, posts `code` and
   `state` to `eb-callback`, and ends with "return to the app". The function does one
   statement: `update bank_connections set auth_state = null where auth_state = $1 and
   auth_state_expires_at > now() returning *`; no row means replay or expiry. It then calls
   `POST /sessions {code}`, stores `session_id` and `valid_until` on the connection and the
   accounts in `bank_accounts` by `identification_hash` (re-consent keeps mappings), and
   sets `active`. The browser's IP and user agent are stored on the run for PSU headers.
3. **Initial pull, immediately.** Revolut releases history older than 90 days only for five
   minutes after consent, other banks for about an hour, so the pull starts inside the
   callback invocation. The function answers within a second with the `sync_runs` id and
   continues in the background (`EdgeRuntime.waitUntil`, **verify in M3**). The worker uses
   `strategy=longest` with no `date_from` (the AIB connector rejects explicit ranges over 90
   days; `longest` returns what the bank allows), sends the user's PSU headers on every page
   so the pull counts as user-present, pages until no `continuation_key`, and writes through
   `import_rows()` in chunks of up to 500 rows. Near 100 s of wall clock it re-invokes
   `eb-sync` with `{run_id, state}` and `x-cron-secret`; `hop > 20` aborts the run. The PWA
   shows progress from `sync_runs` over Realtime.
4. **Mapping.** New bank accounts without an `account_id` raise `unmapped_bank_account`;
   rows wait in `bank_rows` (`held_reason = unmapped`) and are applied when the owner maps
   the feed to an account in one of their budgets (trigger-enforced). Creating an account at
   mapping offers an opening balance = bank balance − Σ fetched rows, dated the earliest
   fetched row.

Every other member's connection is identical with their own application id and key secret. The sandbox
application and Mock ASPSP (synthetic data only) exercise this flow in CI before anyone
consents for real; the Revolut five-minute window can't be repeated for 180 days.

**As built (M3a).** Functions `eb-auth-start`, `eb-callback` and `eb-sync-worker`
(supabase/functions/README.md); each database step is an `eb_*` SQL function the service role
calls (migration `20261022040100`), so PGlite tests every one. Where it differs from the text above:
- The re-invocation goes to a new function, **`eb-sync-worker`**, not `eb-sync` (which stays the
  M3b cron entry point): `POST {run_id, state}` with `x-cron-secret`; it takes the run over only
  if the stored state is exactly that one (a compare-and-set that also sets a new lease), so a
  repeated or late request cannot pull twice. The callback hands over the same way when the
  runtime has no `EdgeRuntime.waitUntil`. A crashed invocation leaves its run `running`; M3b's
  scheduler should end such runs.
- `eb-callback` answers after the code exchange (`POST /sessions`) and the database writes, so
  the page can say whether the bank accepted; only the pull runs in the background. A new session
  ends any run of that connection still running (`superseded`).
- The PSU details are the callback request's first `x-forwarded-for` address and its
  `user-agent`, kept in the run's state while it runs; a trigger drops them whenever the run
  stops (ok, partial, error, too many hops, superseded).
- Every write of the worker (`eb_store_balance`, `eb_import_rows`, `eb_run_checkpoint`,
  `eb_run_finish`) carries the run's lease, so an invocation that lost the run to the next one
  (a handoff answered too late) can neither write to it nor end it; it stops as "lost".
- A pending row waits in the run's state until its account's last page and then goes to
  `import_rows()` with the account's other pending rows, so §4 step 4's occurrence count covers
  the whole fetch and no booked row of the same fetch can claim it. That call is made even with
  no pending rows: it replaces the pending rows an earlier fetch left waiting in `bank_rows`. A booked row without an
  `entry_reference` counts its (booking date, amount) across pages and hops the same way.
  Statuses: BOOK booked, PDNG and HOLD pending, anything else skipped.
- A failed `GET /balances` (bank-side or other) is skipped and the pull goes on; a dead session
  or the rate limit stops it. Session codes: `EXPIRED_SESSION`, `CLOSED_SESSION`,
  `REVOKED_SESSION`, `SESSION_DOES_NOT_EXIST`, `INVALID_SESSION`; bank-side: `ASPSP_ERROR`,
  `ASPSP_TIMEOUT`, `ASPSP_UNAVAILABLE`, any 5xx or no answer **(verify the enum in M3b)**.
- Unmapped rows wait in `bank_rows` once per key (the booked row's `eb:` reference; for a pending
  row its date, amount, payee and occurrence), so a retried page adds nothing. `map_bank_account()`
  (the owner; an account in a budget they belong to, same currency, not closed, one feed per
  account, no re-linking to another account yet) imports the first 500 and `apply_held_rows()`
  the rest, booked rows oldest first, an account's pending rows all in the call with its last
  booked ones (never split, since the occurrence count restarts per call); applied rows leave
  `bank_rows`. Rows that cannot import yet (no rate for the currency) leave the link in place and
  keep waiting; so does a page of a linked account that `import_rows()` refuses during a pull,
  which goes on. The Connections page offers "Import waiting rows" for a linked account with rows
  waiting, and offers linking only once the pull has finished. A page and `map_bank_account()`
  lock the bank account row, so they never interleave.
  The `unmapped_bank_account` alert has no budget, so it shows on the Connections page (Settings →
  Bank connections), not on a budget's review list; the link resolves it.
- The opening balance offered (`bank_account_summary()`) is the bank balance less the waiting
  booked rows dated up to the balance's own date (a closing balance is usually yesterday's), and
  less the pending rows up to that date too when the balance is an "available" type (`…AV`).
- §4 step 2's ±3% (another original currency) leaves a reconciled pending row alone and ranks
  candidates by how close the amount is.
- The user's token is verified against the project's JWKS (ES256 or RS256; an HS256 token is
  checked with `GET /auth/v1/user`) and must name a user (`sub`); its `aal` is not checked,
  like the database's identity helper (login is password-only, AGENTS.md decision 5).
- Both functions answer CORS for the app's addresses only (`instance.json`), so the flow runs
  from the production site; a draft's Version URL cannot call them. The redirect URL sent to
  the bank is always `appOrigin`'s `/auth/callback`.
- Not verified without the sandbox (SETUP.md "Add-on 1"): `EdgeRuntime.waitUntil` under the free
  wall clock, `x-forwarded-for` as the browser's address, `POST /sessions` returning
  `access.valid_until` and accounts with `uid` and `identification_hash`, the Mock ASPSP's listing
  under IE, and the JWKS endpoint answering without an `apikey`.

## 4. The import procedure, `import_rows()`

For each normalised row, in order (all within one transaction per chunk, a per-batch
"claimed" set preventing two rows from taking one twin):

0. **Hold**, never insert: rows dated after today (Europe/Dublin) → `bank_rows`
   (`future_date`), retried daily; rows dated before the account's `opened_on` may only
   claim an existing row (step 3) and otherwise go to `bank_rows` (`before_opening`) for
   review ("Migrated history and held rows" below). For migrated accounts the cutover date
   (`accounts.cutover_on`) plays the same role, whatever the opening date says: the line is the
   later of the two. A row of amount 0 is skipped, never held or inserted (same section).
1. **Exact id.** Booked row with an `entry_reference`: `bank_reference = eb:<identification_hash>:
   <entry_reference>`; without one, `eb:<identification_hash>:<booking_date>:<amount>:<n>`.
   Existing `(account_id, bank_reference)` → update only bank fields (`bank_memo`,
   `bank_date`, `last_seen_at`; a changed amount on a plain row updates `amount` and
   recomputes `amount_budget`, on a split or transfer row sets `needs_review =
   'bank_amount_changed'` instead). Never touch category, payee, approval or `memo`. Done.
   PTSB references are synthesised by Enable Banking: for PTSB, an unseen reference whose
   amount, `bank_date` and normalised payee match an existing `eb:` row raises
   `possible_duplicate` instead of inserting **(verify in M3)**.
2. **Claim a pending twin.** Booked row: find a non-deleted `pending` row in the same
   account, same amount (±3% when the raw row shows a different original currency, exact
   otherwise), `bank_date` within ±3 days of the booked row's `transaction_date` (else
   `booking_date`), kind `normal`, not already claimed; a split parent only by its exact total.
   Prefer the closest date, then the oldest. Convert: set `bank_reference`, `bank_status =
   booked`, `bank_date`, and `date` (unless it is in a transfer, where the transfer's date
   stays, or a split, which keeps its own), `cleared = cleared`, `pending_key = null`; keep
   everything the user set. Done.
3. **Claim an unlinked twin.** Booked row: find a non-deleted row in the same account with
   `bank_reference is null`, `import_source in ('manual','scheduled','ynab','csv')`, kind `normal` (a
   split parent counts by its total), same amount, `bank_date` or `date` within ±1 day (a
   transfer side the app made, `manual` or `scheduled`: `date` within ±4 days, §7 "Transfers in
   the payee field"),
   preferring the same normalised payee, then a plain row over a split. Convert as in step 2
   but keep `source_id`, and never downgrade `reconciled`. This is how the first sync after
   migration, and CSV-then-API, avoid duplicating history.
4. **Pending rows.** `pending_key = p:<account_id>:<first_seen_date>:<amount>:<normalised payee>:<n>`
   where `n` counts identical keys in this fetch and `first_seen_date` is the bank's
   `transaction_date`, else `value_date`, else the stored first-seen date; upsert on
   `(account_id, pending_key)`, `cleared = uncleared`, `last_seen_at = now()`. Pending rows
   are **never auto-deleted**: one not seen for 7 days (counting only fetches whose window
   covered its date) raises `pending_stale`; the user removes it from the review list.
5. **Insert** otherwise: `cleared` per status, `approved = false`, `amount_budget` per rules
   §12 for foreign accounts (rate for the date; error if none), `bank_date` = `booking_date`
   for booked rows, then §5–§7. The payee is found as §5 "Payee identity (2026-10-24)" says; a
   twin claimed in step 2 or 3 keeps its payee and takes the bank row's `counterparty_key`.

**CSV rows.** `source_id = csv:<account_id>:<date>:<amount>:<payee tag>:<n>` with `n`
counting identical (date, amount, payee) rows within the file; the payee tag is the first 8 hex
digits of `md5` of the bank's payee text with whitespace runs made one space (no case folding,
so no locale). The payee keeps the id independent of the file's order: with YNAB's
(date, amount, n) alone, a later export listing a same-day, same-amount row first would take
an earlier row's id (M1c review). The adapter's payee text is therefore part of a row's
identity. The date column is per adapter (Revolut: Completed Date when completed, Started Date
when pending). Order: exact `(account_id,
source_id)` → step 3 claim against any existing row (an existing `eb:` row makes the CSV row
a duplicate, never a conversion) → insert with `on conflict do nothing`. Revolut `PENDING`
rows import as pending with the §4.4 key; a `REVERTED` row soft-deletes its pending twin;
`DECLINED` and `FAILED` are skipped **(verify on samples)**. Revolut's `Fee` column is not
netted into `Amount`: a non-zero fee becomes a second row (`source_id` suffix `:fee`, payee
"Revolut fee"). Uploads are previewed (`p_commit = false` returns new/duplicate/held counts
and the held rows) and then committed; files never leave the browser and are refused above
2 MB.

**As built (M1c).** `import_rows()` runs the steps above per row, pending rows first, then
reverted ones, then booked ones (each in file order), under one advisory lock per budget, for
CSV and manual batches; a row found by its exact id counts as claimed, so a row the file still
lists as pending is never taken by a booked one; bank-API rows take the same path with a
`bank_reference` the caller computed (the `eb:` formats, PTSB's `possible_duplicate` and the ±3%
tolerance for foreign originals are M3). Choices the text above leaves open: a REVERTED row
finds its pending twin by the §4.4 key without its occurrence number; a booked CSV row first
tries step 2 (its Revolut Started Date travels as `transaction_date`), and step 2 prefers the
same normalised payee before the closest date; a converted row keeps its old `pending_key` in
`source_ref.pending_key`, so an older file that still lists it as pending does not bring it
back; step 3 never takes a row
another CSV id already names, a row this batch inserted or one it already claimed; a claimed
reconciled row keeps its date as well as its state; a claimed row that already had a
`source_id` keeps it and records the CSV id in `source_ref.csv_id`; soft-deleted rows keep
their ids, so a deleted import is not re-created; held rows are stored once per key and
resolved when a later upload imports them; §7 also considers rows this batch converted, and the
re-dated leg notes its old date in the memo (budget-rules.md §5). The app sends
`{today, account_id, file_name, rows}` with a fresh batch id, first as a dry run.

**As built (M3a).** Bank-API rows (migration `20261022040000`): an `enable_banking` batch refuses
a booked row without an `eb:` reference and a pending row with one (the job computes the
references; a pending row is keyed by step 4). Step 2's ±3% for a booked row whose
`exchange_rate.instructed_amount` names another currency is built (exact amounts preferred, never
for a transfer side, the converted row takes the booked amount). The bank's raw row is kept in
`source_ref.raw`. PTSB's `possible_duplicate` and `pending_stale` stay M3b.

**As built (M3b).** Migration `20261022050100`. Step 1 for PTSB (the batch's account is linked to
a bank account of a connection whose `aspsp_name` reads PTSB or Permanent TSB): a booked row whose
reference is unseen, that has no pending twin (step 2 runs first, so a pending row turning booked
still converts), and whose amount, `bank_date` and normalised payee match a live `eb:` row of the
account that this fetch does not list, is not inserted. It waits in `bank_rows` (`held_reason =
'possible_duplicate'`, `payload.duplicate_of`); the existing row gets `needs_review =
'possible_duplicate'` (when it has no other flag) and the budget's members an alert. The review
list answers with `resolve_possible_duplicate()`: "Same payment" (the waiting reference then means
that row, so later fetches update it as step 1) or "Separate payment" (imported as new, past the
check). Other banks are unaffected. Step 4: the account's last call of a fetch carries the fetch's
window (`date_from`; none for the initial pull, meaning all history); each pending Enable Banking
row of the account dated in that window and not listed gets `transactions.pending_missed_at` (once
a Europe/Dublin day), and a listed one has it cleared. `pending_stale` is `pending_missed_at` at
least 7 days after `last_seen_at`, so a connection that stopped syncing makes nothing stale, and a
pending row dated before the window never goes stale through routine syncs. CSV pending rows keep
the M1c rule (not in an upload for 7 days). "Dismiss as reverted" on the review list is
`dismiss_pending()`: a soft delete with `source_ref.reverted`, never for a transfer side or split;
the kept `pending_key` stops the bank bringing it back.

**Migrated history and held rows (2026-10-22).** Migration `20261022230000`, the eb-rows change
and the Review page. Written after the first real pull after the YNAB cutover: step 3 claimed
almost every migrated row on its own date, and the booked rows dated before the cutover that
found no twin were held `before_opening`. Most of those had a migrated split of the same total,
many were amount 0, a few had a migrated transfer side two to seven days away, and the rest had
nothing near them. The rules:
- **A split is one row of its total** (steps 2 and 3). Step 3 claims an unlinked split parent
  (manual, migrated or CSV) whose total is the bank amount, within ±1 day; step 2 converts a
  pending split whose total is the booked amount exactly (never by the ±3%, which would change
  an amount its lines must add up to). The parent keeps its lines with their categories and
  transfers, its payee, memo and approval, and its date (a line may be a transfer, whose date
  is the transfer's); it takes the bank fields like any claimed row: `bank_reference`, booked,
  `bank_date`, the bank's payee and memo, `cleared` unless reconciled. Among equal candidates a
  plain row is taken before a split. Before this, splits were never claimed: YNAB history holds
  them (a shop across two categories), and a person may split a row before the bank's arrives,
  so the bank's row was held before the cutover or inserted next to the split after it.
- **The window stays ±1 day**, for transfer sides too. YNAB dates a transfer by its outflow
  and the bank books the inflow side days later, but such sides are few; a wider window would
  let a bank row take another week's row of the same amount (a weekly top-up), and that row's
  own bank row would then come in again as new. They wait on the review list.
- **Amount 0 is not a row.** Revolut lists card checks and the like at €0.00; no money moved,
  and YNAB never had them. `normaliseTransaction()` drops a booked or pending row of amount 0,
  as it drops a status it skips, and `import_rows()` skips any row of amount 0 (counted
  `skipped`), so a CSV file and the rows already waiting behave the same.
- **Re-trying held rows.** `retry_held_rows(p_account)` sends the account's `before_opening`
  rows dated before its opening date through `import_rows()` again, their held copies removed
  first and one new batch per source (`file_name` "held rows retried"): each row claims a twin
  under the current rules, is skipped (amount 0) or is held again. Step 0 still holds it, so a
  re-try never inserts a row and cannot duplicate one. It is run once after a rule change like
  this one (by the database owner after the migration, or by a member).
- **The review list settles the rest**, one row at a time, `resolve_held_row(p_row, p_import)`:
  - *Already in the budget* (`p_import` false): the row stays in `bank_rows` as `held_reason =
    'dismissed'` (`payload.dismissed`: the date and who), leaves the list and the `held_rows`
    alert, and a later fetch or upload of the same key counts as a duplicate. Routine syncs
    overlap seven days and a re-consent fetches 89, so these rows do come back.
  - *Import as new* (`p_import` true): through `import_rows()` in a new batch past step 0
    (`allow_before_opening`), so steps 1–3 still run first and a twin that appeared since is
    claimed; otherwise the row is inserted at its bank date, unapproved, then §5–§7, and it adds
    to the account's balance from that date. Refused for a row dated before the account's
    earliest starting balance, which already counts it (budget-rules.md §7): such a row is
    already in the budget, or, in an account opened in the app, the opening date moves earlier
    in Account settings and `apply_account_held_rows()` re-bases the starting balance. In a
    migrated account it is already in the budget.

  Only `before_opening` rows; members of the batch's budget, audited; not Claude's (Claude
  never imports). A dismissed row can be seen in `bank_rows` but is not undone from the app.
- **The cutover stays the line (2026-10-24).** Migration `20261024120000`. Moving a migrated
  account's opening date back (the settings sheet offered "Use <earliest> as the opening date")
  let `apply_account_held_rows()` import every row held before the cutover as new: the rows
  step 3 had not claimed were mostly YNAB transfers the bank booked two to four days later, so
  they came in a second time, and the re-base took their sum out of the 2022 starting balance.
  Now `accounts.cutover_on` keeps the export date (§11 step 2; backfilled from the day the
  account's YNAB rows were loaded) and is not the person's to change. Step 0, `retry_held_rows()`
  and `apply_account_held_rows()` use the later of `opened_on` and `cutover_on`, so a row
  before the cutover is settled only on the review list, one at a time, whatever the opening
  date says; the opening date of a migrated account may move to its real one freely. The
  re-base takes out only the rows dated before the starting balance (budget-rules.md §7);
  with none, the starting balance stays as it is. Account settings shows a migrated account's
  rows from before its cutover as waiting on the review list, without the opening-date button
  or the import.

**As built (2026-10-23): scheduled rows.** Migration `20261023120100`. A row a schedule entered
(`import_source = 'scheduled'`, data-model.md §4 "Scheduled transactions") is a row the app
wrote before the bank's arrived, like one typed by hand, so step 3 claims it the same way: a
booked bank row of the same account and amount with `bank_date` or `date` within ±1 day takes
it, the row keeps its payee, category, memo and approval and becomes cleared and booked, and
nothing is inserted next to it. The window stays ±1 day: a bank that books two or more days
after the scheduled date brings its own row, and the review list shows both. A scheduled
transfer's sides are the exception since 2026-10-25: ±4 days, as every transfer side the app
made (§7 "Transfers in the payee field"). CSV rows already
claimed any row without a CSV id. Tested in `engine/tests/bank-sync.test.ts` and
`scheduled.test.ts`. Since 2026-10-26 the window for every row the app wrote is 7 days, and a
pending row claims it too ("Rows the app wrote meet the bank's" below).

**Rows the app wrote meet the bank's.** Migration `20261026120000`. Written after
the first card pre-authorisation in a Revolut account: an EV charger held a round amount, Revolut
changed that same payment to the smaller final charge when the charging ended, and the app showed
two pending rows, because the §4.4 key holds the amount. Both rows carried the same `entry_reference`
(research.md §2). The same look showed that a row typed by hand never met its bank row in a
Revolut account: Revolut sends card payments pending first, step 4 inserted the pending row next
to the typed one, and at booking step 2 took the bank's pending row, so the typed row stayed a
duplicate for good. The rules, in pipeline order:

- **An app-made row** is a live row with `import_source` `manual` (typed) or `scheduled`, kind
  `normal`, no `bank_reference`, no `pending_key`, no `bank_status` and no CSV id, that the
  incoming row was not kept apart from (`source_ref.kept_apart`, below). A split counts as one
  row of its total, a transfer side as a row of its amount.
- **A pending row's own reference.** A pending row with an `entry_reference` keeps it as
  `source_ref.pending_ref`. Step 4 first looks for the exact `pending_key` as before; when there is
  none, a live pending row of the account with the same `pending_ref`, the same direction, a
  `bank_date` within 7 days and the same normalised payee is that payment with a new amount: its
  `amount` (a split or transfer side keeps its own and gets `needs_review =
  'bank_amount_changed'`), `bank_date`, `pending_key` (the old key moves to
  `source_ref.pending_key`, so it cannot come back as a row), `last_seen_at` and the bank fields
  change; payee, category, memo, approval and the date a person set stay. A reconciled row keeps
  its amount too and is flagged the same way. A reference that two pending rows of one fetch carry
  is used by neither. Counted as `updated`.
- **A booked row takes its pending row by reference** (step 2, before the amount match): a live
  pending row of the account whose `pending_ref` is the booked row's `entry_reference`, the same
  direction, `bank_date` within 7 days of the booked row's transaction date (else booking date),
  not claimed, converts as step 2 says whatever the two amounts: a plain row takes the booked
  amount, a split, a transfer side or a reconciled row keeps its own and gets
  `bank_amount_changed`. Revolut keeps the
  reference at booking (research.md §2, seen once on 2026-10-26); a bank that does not falls back
  to step 2's amount match as before.
- **A pending row claims an app-made row** (step 4, when no row has its key or reference): an
  app-made row of the same account and amount dated within 7 days of the pending row's date (its
  transaction date, else value date), preferring the same normalised payee, then the closest
  date, a plain row over a split, the oldest. The app-made row becomes the pending row:
  `bank_status = 'pending'`, the `pending_key`, `bank_date`, `date` (not for a transfer side, a
  split or a reconciled row), `source_ref.pending_ref` and `raw`, the bank's payee text, memo and
  counterparty key, `last_seen_at`; its `cleared` state, payee, category, memo and approval stay.
  Nothing is inserted, and at booking step 2 converts this same row. Counted as `matched`. The
  bank's pending list keeps it fresh as any pending bank row (`pending_missed_at`, stale after 7
  days, "Remove" on the review list), since `source_ref.matched.source` names the feed.
- **Step 3 gives app-made rows 7 days.** A booked bank or CSV row claims an app-made row of the
  same amount dated within 7 days of its booking date or its transaction date, where it was ±1 day
  (±4 for an app-made transfer side). Migrated YNAB rows and CSV rows keep ±1 day: the cutover
  measured that window (§13). The order is unchanged: the same normalised payee, then the closest
  date.
- **A pending amount that changes re-checks.** A pending row the bank made (not app-made, never
  claimed) whose amount changed by its reference looks for an app-made row of the new amount as a
  new pending row would; one found takes the bank row's place as "Same payment" below does, and
  the bank row goes. A charger's hold that becomes the final charge thus meets the charge typed by
  hand.
- **A booking re-checks too.** When step 2 converts a pending row the bank made (never claimed, not
  a split, a transfer side or a reconciled row), by reference or by amount, an app-made row of the
  booked amount within 7 days (as a pending row would find it; the keys the person kept apart from
  the pending row count too) takes the bank row's place the same way. This joins a row typed after
  its pending row arrived (the pending row found nothing to claim then) and a hold that books at
  its final amount under its reference.
- **One batch with both.** Pending rows go first in a batch, so before them each booked row of the
  batch reserves the app-made row it would meet; a pending row of the same batch neither claims
  nor asks about a reserved row. A file with yesterday's booked coffee and today's pending one
  joins the typed coffee to the booked line.
- **What a claim records.** Every claim of an app-made row (pending, step 2 on a converted one,
  step 3, a re-check of a pending amount or a booking, "Same payment") writes `source_ref.matched = {amount, date, cleared,
  bank_amount, source, batch, at}`: the row as the person had it, the bank's amount, the feed
  (`enable_banking` or `csv`) and the batch. A later claim of the same row (its pending row
  booking) keeps the first record.
- **Close amounts ask.** A new bank or CSV row (booked or pending) that claimed nothing, facing an
  app-made plain row (not a split, not a transfer side) of the same account and direction, a
  different amount at most €2 or 10% of the bank's amount away (whichever is more), dated within
  7 days, not reconciled, with the same payee (the payee the new row resolved to, or the same name): the new row
  is inserted with `needs_review = 'possible_match'` and `source_ref.match_of` naming the
  app-made row (the closest amount, then the closest date, then the oldest). Counted as
  `possible_match`. The review list asks "Same payment" or "Separate payment"
  (`resolve_possible_match(p_txn, p_same, p_version)`, on the bank row):
  - *Same payment:* the app-made row takes the bank row's place. It takes the bank's amount, its
    date (not for a transfer side, a split or a reconciled row), status, `cleared` (booked:
    cleared; pending: as it was; reconciled stays), references and bank fields, and keeps its
    payee, category, memo and approval; a category the bank row had fills an uncategorised one.
    The bank row is soft-deleted with `source_ref.joined_into`, after giving its keys up, so later
    fetches find the app-made row. Refused for a bank row in a transfer or split, in a closed
    account, and when the app-made row is gone, reconciled or already met another bank row (the
    card then offers only "Separate payment").
  - *Separate payment:* the flag clears and the app-made row records the bank row's keys in
    `source_ref.kept_apart`, so a later amount change, booking or fetch of that payment never joins
    the two; both rows stay.
  When step 7 links the new row as a transfer, the question goes; a possible transfer waits until
  the question is answered.
- **Not the same payment.** `unmatch_transaction(p_txn, p_version)` on a row with
  `source_ref.matched`, not reconciled, not in a closed account: the row gets back its amount, date and cleared state from
  `matched`, loses the bank's status, keys and fields, and records the bank's keys in
  `source_ref.kept_apart`, so no claim takes it for that payment again. A new row takes the bank's
  part: the amount the bank last sent (`matched.bank_amount`, whatever the person changed since),
  its bank date as its date, status, keys, payee text, memo and
  counterparty key, `cleared` per status, the payee and category the rules give it (§5–§6),
  unapproved, `import_source` from `matched.source`. Returns `{id, version, new_id}`.
- **Remove a pending row.** The review list offers "Remove" on every pending row, not only on stale
  ones (`dismiss_pending()`). On a pending row that was app-made it gives the person's row back as
  "Not the same payment" does and removes only the bank's part. Either way the kept key stops the
  bank bringing the pending row back. A booking under the removed row's reference finds no pending
  row and arrives as a new one on the review list; a booking without that reference cannot be told
  apart from any other and is matched as one. A CSV "reverted" line does the same to a pending row
  that was app-made: the person's row comes back and only the bank's part goes
  (`source_ref.reverted = 'csv'`); a reconciled one is flagged `bank_reverted` instead.
- **Transfers.** A typed or scheduled transfer side the bank's payment joined counts as confirmed
  by the bank (`confirmed_by_import()`, budget-rules.md §5): ending or deleting the transfer keeps
  it as a plain row.
- **The pair already in the register.** The migration copies `pending_ref` onto the live pending
  bank rows from their stored raw row (not where two pending rows of one batch carry the same
  reference), then soft-deletes a live pending bank row (not a split or transfer side) whose
  reference a booked row of the same account carries, or a newer pending row of another batch with
  the same payee, in the same direction with bank dates within 7 days, with
  `source_ref.reverted = 'superseded'`. The row that stays (the booked one, else the newest) takes
  the superseded row's category, memo and approval where it has none.

Tested in `engine/tests/smooth-matching.test.ts`.

| Bank | Adapter facts (research.md §6) |
|---|---|
| Revolut | 10 columns by name; `YYYY-MM-DD HH:MM:SS`; signed Amount; separate Fee; State PENDING/COMPLETED/REVERTED; one file per currency |
| AIB | 12 columns, three header generations, select by name; `dd/mm/yyyy`; Debit/Credit columns; comma thousands inside quotes; no pending rows |
| Bank of Ireland | `Date, Details, Debit, Credit, Balance`; `dd/mm/yyyy`; desktop export only; no credit-card export |
| PTSB | columns unknown; sample shows quoted `Date, Description, Money in, Money out, Balance`, `dd Mon yy`, malformed rows; validate on a fresh export |

## 5. Payee clean-up

1. `normalise_payee(raw)` (pure SQL so Claude can test it): trim, collapse whitespace, drop
   prefixes (`CARD PAYMENT TO`, `POS`, `VDP-`, `VDC-`, `D/D`, `SEPA`), trailing card
   fragments, dates and reference numbers; title-case unless an acronym.
2. Aliases run on `bank_payee_raw` in the order exact → prefix → regex, by `priority`, first
   hit wins, `hits` incremented; an alias may set the category and `auto_approve`.
3. No alias: the normalised name is the payee, created if new.
4. Learning: renaming the payee of an imported row (app or `set_payee`) offers "always rename
   rows like this", creating an exact alias.

**Payee identity (2026-10-24).** Migrations `20261024100000` to `20261024100300`. Step 3 no longer
creates a payee per spelling: a row finds its payee by the other side's account, then by a key
of its text, then by likeness.
- **Counterparty key.** `_shared/eb-rows.ts` takes the other side's account (`creditor_account`
  on an outflow, `debtor_account` on an inflow; the IBAN, else `other.identification`, spaces
  removed, upper case) and keeps the first 16 hex characters of its SHA-256 as the row's
  `counterparty_key`, stored on `transactions`. The identifier itself is never stored or
  logged: the raw payload masks both sides (`maskIban`; another identification as `…` and its
  last four). CSV and YNAB rows carry none. Rows stored before this masking are masked the same
  way by migration `20261024110400` (`source_ref.raw`, `bank_rows.payload.raw`, the pending rows
  of finished runs' `sync_runs.state`, and the audit log's copies of `source_ref`; a running run's
  state is left alone, as a worker compares it exactly), idempotently and without audit rows.
- **Name keys.** `private.payee_key(raw, source)`, the source being the account's bank (`aib`,
  `boi`, `ptsb`, `revolut`, from the connection's ASPSP) or else the batch source. It drops the
  generic prefixes (card payment to, contactless, SEPA DD/CT, direct debit, standing order) and
  the bank's own (AIB `VDP-`, `VDC-`, `VDA-`, `D/D`; BOI `POS`, `POSDDMON`, `365 Online`, `D/D`;
  PTSB `POS`, `CNC`, `DD` and, for PTSB only, `ATM`; Revolut `Payment to`, `Transfer from`, `To`,
  `From`; every bank's when the bank is unknown). Then card markers, references (`REF`, `TXN`,
  `AUTH`, `RRN`, … followed by a code holding a digit), dates, times, runs of four or more digits,
  tokens still holding four digits, and `LTD`, `LIMITED`, `PLC`. At the end, while more than one
  word is left: numbers, connectors (`TO`, `AT`, `REF`, `CARD`, …), Dublin districts (`D2`,
  `D6W`), a lone month, and place words (Dublin, Cork, Galway, Limerick, IE, IRL, Ireland, GB,
  GBR) unless they belong to the name (after OF, AND, `&` or DE, and names such as Electric
  Ireland or University College Cork). Accents fold, `&` becomes AND, apostrophes go, and
  everything else is upper-case words. `payees.key` is the key of the payee's own name
  (source `app`), kept by a trigger. `private.payee_display(raw, source)` names a new payee:
  the same words, all-caps text in title case with acronyms and a brand list kept (SuperValu,
  Lidl, McDonald's, eBay, PayPal, …), mixed case as the bank typed it. Both are private and
  tested on 40 synthetic texts (`engine/tests/payee-identity.test.ts`); `normalise_payee()` is
  unchanged and still builds pending keys and prefers twins (§4).
- **Learned keys** live in `payee_keys` (data-model.md §2): kind `counterparty` or `name`, one
  payee per key and budget, with `source` (`bank`, `import`, `match`, `merge`, `ynab`) and
  `last_seen_at` (touched at most daily). They are the second and third kinds of alias beside a
  person's rules (`payee_aliases`, step 2), which still win.
- **Order** for a row no rule matches, and only when the row has no payee yet: (1) a known
  counterparty key, whose text then also becomes a `bank` name key while no payee has that key;
  (2) a learned name key; (3) a payee whose own key it is; (4) the most similar payee by
  pg_trgm similarity over every payee's own key and learned name keys (the engine's own payees,
  Starting Balance, the balance adjustments, FX Adjustment and Trading 212 Balance, never
  match): at 0.8 or more it is that payee and the key is learned (`match`); (5) otherwise a new
  payee named by `payee_display()`, its key learned (`import`) when it differs from the name's,
  and when the best candidate scored from 0.55 to under 0.8 a `payee_merge` item asks whether the
  two are one (§12); below 0.55 nothing is asked. The counterparty key is then learned for the
  payee (`bank`). `source_ref.payee_match` says which step it was: `counterparty`, `name key`,
  `payee key`, `similar 0.86` or `new`. Candidates are found through trigram indexes, the
  threshold 0.55 being set on the functions.
- **Transfers.** Matching (§7) never changes a payee or a key, so a linked side keeps both.
- **Renames** (2026-10-24, migration `20261024110200`). When a person gives an imported row another
  payee (`set_payee()`, or the register's `update_transaction()`), the learned keys that row
  carries move with it: its counterparty key, and its bank text's name key as any of the import's
  sources would compute it, when they point at the old payee; their `source` becomes `rename`. The
  bank's next row from that account or with that text then lands on the payee the person chose.
  The old payee's own name key and keys another payee holds stay; two payees that are one are
  merged (`merge_payees()`).
- **Look-alikes.** `payee_merges` holds the proposed pairs, `open` until answered.
  `merge_payees(p_from, p_into)` moves every row (deleted ones too), schedule, rule and key of
  `p_from` to `p_into`, keeps `p_from`'s own key as a `merge` name key, gives `p_into` the
  learned default when it has none, re-points `p_from`'s other open pairs (a `keep apart`
  answer wins over an open pair), and deletes `p_from`; audited, one budget only.
  `keep_payees_apart(p_a, p_b)` records the pair as `apart`, so it is never proposed again.
- **Backlog.** `rebuild_payee_keys(p_budget)` recomputes every payee's key from its name and
  proposes each pair scoring 0.55 or more that has no answer or proposal yet (the payee with
  fewer rows into the one with more), so the spellings imported before this change reach the
  list. It never merges; audited. All three functions are the app's, for members; Claude reads
  `payee_keys` and `payee_merges` and merges nothing.
- **YNAB.** `migrate-ynab aliases` (§11) gives the migrated payees the bank texts YNAB saw.
- Similarity is by trigrams, so a short name against a longer one scores low (TESCO against
  TESCO STORES is 0.46): such pairs become one payee through their counterparty key, a rule, or
  a merge after `rebuild_payee_keys()` proposes it.

## 6. Auto-categorisation and approval (on-budget rows only)

Precedence: alias category → payee `default_category_id` → none. Transfers (§7) override
both. A learned default is never Inflow: Ready to Assign: income is only ever set by an alias
(salary, rent received, Household contribution), so a refund never silently becomes income.
`default_category_id` is learned on approval: same category again → `consistent_count + 1`;
a different one → replaced, count 1.

Auto-approve only when the alias says so, or `consistent_count ≥ 3` and the amount is within
3× the payee's median. Everything else stays unapproved for the review list; Claude's
`approve()` and `set_category()` are the manual path; `apply_rules()` re-runs §5–§6.

**Categories from history (2026-10-24).** Migrations `20261024110000` to `20261024110300`. A row
that arrives from the bank or a CSV gets the category the budget's own history gives it, with a
confidence, so the review is confirming rather than deciding. A person's rules still win: the
order for an on-budget row is (1) a payee rule (alias) with a category; (2) the history signals
below, first decisive one winning; (3) for a payee with no history in the last 12 months, the
learned default above; (4) the merchant category code; (5) nothing. Scheduled-row claims (§4
step 3) and transfers (§7) come before and after as they did. `private.suggest_category(budget,
payee, account, amount, date, mcc)` holds the signals; `private.payee_rules()` puts them between
the rules and the learned default for `import_rows()`, `apply_rules()` and the backlog.
- **Refund follows the purchase.** An inflow from a payee the budget paid the same amount (±1
  cent, in an account of the same currency) within the 60 days before takes that purchase's
  category (an approved purchase first, then the latest): reason `refund`, confidence 0.95, never
  approved by itself.
- **Payee history.** The payee's approved, categorised plain rows dated in the 12 months before
  the row (later ones count too, for the backlog), the newest 20 at most. Each weighs
  0.5^(days from the row / 90), so a row's weight halves every 90 days, and three times as much
  when a person corrected it to its category (below). Confidence is the favourite category's
  share of the weight, to two places, reason `history`:
  - ≥ 0.9 with at least 3 rows of that category: assigned and approved, when the amount is within
    3× the median of those rows and has the same sign (the guard above, so an outlier or a
    reversal waits for a person);
  - 0.6 to < 0.9, or ≥ 0.9 with 1–2 rows: assigned, left unapproved;
  - < 0.6: nothing assigned; `source_ref.suggestions` holds the top two `{category_id,
    confidence}` for a later app release to offer one tap away.
  Inflow: Ready to Assign is never assigned by history (income stays a rule's or a person's, as
  above): as the favourite it is only a suggestion. Rows of the batch being imported are not
  history, so a file's result does not depend on its order.
- **Amount bands** (within the payee's history, before the favourite is taken). When at least two
  categories have three or more rows in the account's currency, and the amount lies inside
  exactly one's [lowest, highest] range and that range overlaps no other's, that category wins:
  reason `amount_band`, confidence 0.95, approved (its rows bound the amount). The phone bill
  against the new handset from the same shop; outside every band, history decides.
- **Merchant category code.** Only when the payee has no history: Enable Banking's
  `merchant_category_code` (four digits, carried by `_shared/eb-rows.ts` into the normalised row,
  `source_ref.mcc` and a held row's `bank_rows.payload`; CSV rows have none) is looked up in
  `mcc_categories` (47 common codes: groceries, restaurants and cafés, fast food, pubs, transport,
  taxis, fuel, parking, pharmacies and health, utilities, phone, internet, streaming and digital
  goods, insurance, DIY and home, clothing, airlines, hotels, travel agents, gyms, cinemas, tickets)
  and maps to the budget's category of that name, ignoring case, accents, `&`/and and punctuation
  ("🍽 Éating-Out!" is Eating Out): reason `mcc`, confidence 0.7, never approved by itself. The
  names are generic; the owner fits them to their categories by updating `mcc_categories` as postgres.
- **Recorded.** A categorised row carries `source_ref.rule` = the signal, `source_ref.confidence`
  and `source_ref.runner_up` (the second category), e.g. `{"rule":"history","confidence":0.93,
  "runner_up":"<uuid>"}`, so `v_review`'s `rule` column explains it and `rules_health()` counts it;
  a row it approved carries the `auto_approved` mark like a rule's.
- **The switch.** `budgets.auto_approve_from_history` (default true): when false nothing but a
  person's rule approves a row (neither the history signals nor the learned default); the
  categories are still assigned. The owner changes it as postgres until the app has a toggle.
- **Corrections.** When a person (or their Claude, on their word) changes the category of a row
  whose `source_ref.rule` is a signal, through `set_category()` or `update_transaction()`,
  `category_corrections` records (budget, row, payee, signal, suggested, chosen, who, when) and the
  row's reason becomes `source_ref.corrected` `{signal, from}`, so the list no longer calls it a
  suggestion. One correction per row: a later change moves it, going back to the suggestion
  removes it. Once approved, a corrected row counts three times for its new category; after two
  corrections away from a category for one payee (since a correction last chose it), that
  category is never the favourite, nor offered. A correction follows its row's payee (a rename, a
  merge). Choosing a category for a row history could not decide is not a correction (its
  suggestions go). Rules, merges, transfers and splits record none.
- **`apply_rules()`** gives a waiting uncategorised row the suggestion as an import would, approves
  a categorised one whose history now backs it at ≥ 0.9, and drops an old confidence when a rule
  takes over. Its learned default now counts manual and migrated rows towards the median (it left
  out every row without an import batch, so it never approved there).
- **The backlog.** `suggest_for_backlog(p_budget)` gives the rows waiting from before (live,
  uncategorised and unapproved, plain, on-budget, not a transfer side) what an import would give
  them now without a payee rule, oldest first, approved as the thresholds and the switch say; a row
  history cannot decide gets its suggestions. Never a categorised or approved row, never a payee.
  Members from the app, or the database owner as postgres for the one-off run after the migrations
  (the held-row retry's path); not Claude's. Under the import lock; audited. Returns `{rows,
  refund, amount_band, history, learned_default, mcc, approved, suggestions, none}`.

## 7. Transfer matching, inside one budget only

After each chunk, for each new **booked** row `r` of kind `normal`, not split, not already in
a transfer:
- candidates: non-deleted booked rows in other accounts of the same budget, kind `normal`,
  not split, not in a transfer, same currency, `amount = −r.amount` (the account-currency
  amount: two days' rates would price a USD↔USD pair differently; both sides are re-priced at
  the transfer's date), `bank_date` within ±3 days, not claimed by another new row in this chunk;
- exactly one, and `r` is that row's only candidate too → link: create the `transfers` row dated the outflow leg's `bank_date`, set
  both sides' `date` to it (each side keeps its own `bank_date`), clear both categories when
  both accounts are on-budget, keep the on-budget side's category when one is off-budget,
  mark both approved if either was;
- otherwise, with at least one candidate (several, or one that could also pair with another
  row, or a link that would re-date a reconciled row or fail its checks) →
  `needs_review = 'transfer_ambiguous'`, the review screen offers the candidates;
- none → nothing. Payee words like "Top-Up" decide nothing; amounts and dates do.

Pending rows never auto-link. Cross-currency pairs are linked by hand from the review screen
and priced per budget-rules.md §12. The candidate query is scoped by `budget_id`, so a member's
personal Revolut and the joint Revolut can never be paired.

**As built (M4).** Migration `20261022070000` and the app's Review, Rules and register screens.
Where it differs from or adds to §5–§7:
- §5 step 4 is offered in two places: the review list's Rename and the register's edit form of an
  imported row (one with `bank_payee_raw`) whose payee is changed. The rule is exact on
  `bank_payee_raw`; on an on-budget row that is not a transfer it may also set a category (the
  row's own is offered) and, only with a category, auto-approve. `apply_rules()` then runs over
  the budget's waiting rows and the app says how many changed.
- Rules have a page (Review → Rules): every alias of the budget in the order they are tried, with
  its payee, category, auto-approval, priority and hits. Priority, category and auto-approval are
  edited through the table (the M1a column grants, audited by the trigger); a rule is deleted
  with `delete_payee_alias()`, there being no delete grant, and the rows it renamed stay as they
  are; "Add a rule" takes exact, prefix or regex through `add_payee_alias()`. After an add or an
  edit the rules run again (`apply_rules()`); approved rows never change. An alias's `hits` count
  the rows `apply_rules()` changed (M1c counted every waiting row it matched, on every run).
- §6: a rule's approval leaves a mark, `transactions.source_ref.auto_approved` (the Europe/Dublin
  date): a trigger sets it on an imported row (`csv`, `enable_banking`) inserted already approved,
  and `apply_rules()` sets it on a row it approves. A person's approval sets none, nor does §7's
  "both approved if either was". Rows auto-approved before this migration carry no mark.
- §7: "Not a transfer" on the review list is `clear_review_flag(p_txn, 'transfer_ambiguous')`: the
  flag clears, nothing else changes, and the row stays on the list to categorise and approve. It is
  not excluded from later matching: a new row whose only candidate it is, and the other way round,
  still links. The candidates show account, amount, date, payee and the bank's text.
- §7's cross-currency pairs: any waiting row on the review list (unapproved or uncategorised, not
  yet a transfer) has "Link a transfer", the same sheet. Below the same-currency candidates it
  lists `fx_transfer_candidates()` (migration `20261022070100`): live rows in other open accounts
  of the budget in another currency, the opposite way, within ±3 days of the row (bank date, else
  date), plain and not pending (rows typed by hand count, unlike §7's booked-only matching),
  closest in budget-currency value first, at most 20. `link_transfer()` links the pick and the
  transfer triggers price it from the EUR side (budget-rules.md §12, Example 29).

**Transfers in the payee field (2026-10-25).** As in YNAB, a row becomes a transfer in its
payee field, not its category. Written after a migrated transfer whose money went elsewhere
could not be undone in the app (it had no way to call `unlink_transfer()`, and Delete would
have removed the bank's row with the made-up one). Migration `20261025120000`.
- **The payee field.** The register's edit form has a payee picker: what the person types, then
  "Payments and Transfers", one "Transfer to <account>" (an outflow) or "Transfer from
  <account>" (an inflow) for each other open account of the budget, then the saved payees; a
  name typed that is not a saved payee is offered as a new one. The category field follows the
  other account (budget-rules.md §5): "No category needed" between two on-budget accounts;
  required on the on-budget side when one account is off-budget (on the off-budget row the
  field names the other account, whose side carries it); none between two off-budget accounts.
  The row keeps its own payee, bank text and counterparty key underneath (§5); the register
  shows "Transfer to <account>" in the payee column and the bank's text in the edit form.
- **Link before creating.** Choosing an account lists the rows `transfer_partners()` finds there
  (in another currency, `fx_transfer_candidates()`'s for that account): date, amount, payee, the
  bank's text and the category each has now, pending ones marked, the closest first and chosen
  unless the person picks another. "Create the other side" is the last choice, and the only one when
  nothing matches (across currencies it asks what arrives). `set_transfer()` links the choice or
  creates the side, typed by hand and uncleared. The list follows the form: while its amount
  or date is being changed it is the list for the new ones (`transfer_partners(p_txn, p_amount,
  p_date)`), which are saved first. A new row typed with a transfer payee is
  `save_transfer()`'s, as the Transfer sheet's is. An add kept on the phone offline offers no
  transfers: it may be in the database already, so making it a transfer could count the money
  twice (delete it and use Transfer instead).
- **A side the app made is claimed later.** When the bank books that leg, §4 step 3 claims an
  app-made transfer side (`manual` or `scheduled`, not yet claimed by the bank or a CSV) within ±4 days of its
  date instead of ±1: the cutover showed banks booking a transfer's second leg two to four days
  later (§4 "The cutover stays the line"). The claimed side keeps its transfer and its date and
  takes the bank's fields, as any claimed transfer side does. Since 2026-10-26 every app-made row
  has 7 days (§4 "Rows the app wrote meet the bank's").
- **Ending a transfer.** Choosing an ordinary payee for a transfer side ends the transfer
  (`undo_transfer()`, budget-rules.md §5 "Ending a transfer", Example 51) and then saves the
  row as usual (`update_transaction()`, the version `undo_transfer()` returned); should the
  second step fail, the row is already a plain row (Uncategorised and on the review list, unless
  it is the on-budget side of an off-budget transfer, which keeps its category), and the
  form says so. The other side is deleted when only the transfer made it and otherwise stays as
  a plain row, back on the review list when it needs a category; a notice says which. Choosing
  another account moves the transfer there in one `set_transfer()` call. On the review list a
  transfer side's card has "Undo transfer".
- **Deleting a side** deletes the other one only when only the transfer made it
  (`delete_transaction()`); the confirmation says so ("the other side goes too, unless the bank
  sent it").
- **A split's transfer line** is edited in the split sheet. Since 2026-10-26 `save_split()`
  ends the transfer of a line it removes, turns into a category line or moves to another
  account the same way (budget-rules.md §6, Example 52): the other side goes only when only the
  transfer made it, and the sheet says which other sides went and which stay. Before saving,
  the sheet notes that a dropped transfer line's other side "goes too, unless the bank sent it".

## 8. Routine sync within the PSD2 limits

- **Schedule**: pg_cron at 06:00, 12:00 and 18:00 UTC calls `eb-sync` through pg_net with
  the cron secret; the function returns 202 at once and fans out one background worker per
  connection. Three of the four daily background fetches are used; the fourth is headroom for
  rolling-window drift and `ASPSP_ERROR` retries, not a scheduled slot.
- **Per account**: `GET /balances` (prefer `CLBD`, then `ITBD`, then `CLAV`, storing the type
  **(verify in M3)**), then `GET /transactions` with `date_from` = the later of
  (`last_booked_date` − 7 days) and (today − 89 days), no PSU headers, paged. Rows go through
  `import_rows()`; `last_booked_date` advances to the newest booked `bank_date` seen.
- **Errors**: 429 `ASPSP_RATE_LIMIT_EXCEEDED` → run `partial`, next slot. `EXPIRED_SESSION`,
  and the revoked/closed session codes in the OpenAPI enum **(verify in M3)** → connection
  `needs_reconsent` + alert to the owner. Bank-side errors → next slot. Anything else → run
  `error`. `alerts-check` raises `sync_failed` when `last_success_at` is older than 24 h; no
  other threshold exists.
- **"Sync now"**: the connection owner only, with the owner's own IP and user agent as PSU
  headers, so it doesn't count against the daily four; the function refuses a second run
  within 10 minutes.

**As built (M3b).** Functions `eb-sync`, `eb-sync-now` and `alerts-check`
(supabase/functions/README.md); SQL in migrations `20261022050000`–`20261022050300`. Where it
differs from or adds to the text above:
- `eb-sync` (`x-cron-secret`) first ends stale runs (`reap_stale_runs()`), then `eb_sync_begin()`
  creates one `eb-sync` run per connection that is `active` or `expiring`, has a session whose
  `valid_until` has not passed and has no run running (reported as `busy`, skipped), without PSU
  details. It answers 202 and starts one `eb-sync-worker` per run in its background; a run whose
  worker cannot be started ends as error `worker_start_failed`. The worker is M3a's pull with the
  account's `date_from` instead of `strategy=longest`, on the same pages, hops and lease.
- `last_booked_date` moves only when an account's fetch completes (its last call), to the newest
  booked date seen, capped at today, for every pull (initial too). A fetch stopped part way leaves
  it, so the next `date_from` still covers what that fetch missed.
- A 429 or a bank-side error on one account skips that account and the run goes on with the next,
  ending `partial` with the first code (M3a stopped the whole pull on a 429). `sync_failed` is
  raised when two finished runs of a connection in a row were not ok, or nothing was ok for 24
  hours, kept current by a deferred trigger when a run ends and by `alerts-check`; one 429 slot
  raises nothing, the next ok run resolves it. A dead session (`EXPIRED_SESSION`,
  `REVOKED_SESSION`, `CLOSED_SESSION` and M3a's other session codes) sets `needs_reconsent` and
  alerts the owner, as in M3a.
- The run lease (M3a) now ends: `sync_runs.lease_expires_at` is three minutes after the holder's
  last write. `reap_stale_runs()` (pg_cron every 15 minutes, and `eb-sync` at its start) ends a
  `running` run whose lease ended more than 10 minutes ago as error `lease_expired` and drops its
  PSU details; a run never taken over counts from `started_at`.
- `eb-sync-now`: the user's token, `{connection_id}`. Not the owner (or no such connection) →
  403; no live session → 409 `not_active`; another run of the connection running → 409 `busy` with
  its `run_id`; an `eb-sync-now` run of that connection started in the last 10 minutes → 429
  `cooldown` with `retry_after` and `Retry-After`; no client address or user agent → 400
  `psu_unknown`. Otherwise 202 `{run_id}`; the pull sends the PSU headers (first
  `x-forwarded-for` hop, `user-agent`). The Connections page enables "Sync now" for an active or
  expiring connection, follows the run over Realtime, shows "Sync now again in N min", and shows
  `sync_health()` per linked budget ("Household: 0 duplicates").
- Balance type preference (CLBD, ITBD, CLAV) as M3a. Not verified without the sandbox: that the
  bank accepts `date_from` without `strategy` and which pending rows it returns for it (pending
  rows dated before `date_from`), PTSB's `aspsp_name` and how its references behave, the session
  error enum, `x-forwarded-for` and `EdgeRuntime.waitUntil` (as M3a), the pg_cron and Vault calls,
  and how much Realtime traffic the lease updates add.

## 9. Consent lifecycle, alerts, keep-alive

- `alerts-check` (daily 07:00 UTC) raises `consent_expiring` 14 days before `valid_until`
  and sets the connection `expiring`; expiry or a session error sets `needs_reconsent`. PTSB
  recurs about every 3 months, the others about every 6 (research.md §2).
- Re-consent is §3 again from the connection card. New session and uids, same
  `identification_hash`, mappings preserved; a `eb-reconsent` run with PSU headers fetches
  `today − 89` onward. If a consent lapsed for longer than that, `history_gap` points at CSV.
- Alert kinds are the enumerated list in data-model.md; one open alert per `dedupe_key`,
  resolved when the condition clears. In-app banners only.
- Keep-alive: the Cloudflare Worker's cron (`cloudflare/worker.ts`, 03:41 UTC) calls the
  `heartbeat()` RPC daily with the publishable key (no secret at Cloudflare). A GitHub Actions `schedule` workflow does the same
  as a second, independent ping (GitHub disables it after 60 days without repo activity; the
  monthly release tag keeps it alive). Supabase documents API calls as activity; a single
  daily call is the minimum, and normal app use adds to it.

**As built (M3b).** `alerts-check` (`x-cron-secret`) calls `run_alerts_check()`, which records an
`alerts-check` run. Consent: `active` within 14 days of `valid_until` becomes `expiring`, past it
`needs_reconsent` (`last_error_code = 'consent_expired'`); `expiring` with more than 14 days left
is `active` again. Then every kind is raised, updated or resolved from one condition per kind
(`private.alert_conditions()`), one open alert per `(user_id, dedupe_key)`: `consent_expiring:`,
`reconsent:` (kind `needs_reconsent`) and `sync_failed:<connection>` for the owner;
`review_pile:` (20 or more unapproved live rows created more than 7 days ago), `held_rows:`
(rows waiting in `bank_rows` other than previews, possible duplicates and future-dated rows not
yet due; a linked bank account's waiting rows go to its owner), `over_assigned:` (a future month
with negative RTA), `pending_stale:` and `possible_duplicate:<budget>` for each member. Staging
budgets raise nothing. `unmapped_bank_account` keeps its M3a writer; `history_gap` is M3c.
Imports and run ends refresh the kinds they affect at once, and a failure there only logs a
warning, never undoing the write. A dismissed alert whose condition still holds comes back at the
next check.

**As built (M3c).** Migrations `20261022060000`–`20261022060400`, function `eb-disconnect`
(supabase/functions/README.md) and the Connections page's cards. Where it differs from or adds
to the text above:
- **Adding a connection is the owner's own step in the app** (Settings → Bank connections → Add
  connection): the bank (AIB, Bank of Ireland, PTSB from `GET /aspsps?country=IE`, Revolut, which
  Enable Banking lists under LT, or another bank by name and country), the owner's application id
  and which key signs for it (`EB_PRIVATE_KEY_<slot>_B64` for their household slot, by name; the
  key itself stays an Edge Function secret). RLS lets a person insert only their own row, with
  their own slot's key, and edit it only while it is `pending`; a check constraint limits key
  names to `EB_PRIVATE_KEY_1_B64` … `EB_PRIVATE_KEY_4_B64` and
  `EB_SANDBOX_KEY_B64` (rows `postgres` writes, for a sandbox application), and a trigger refuses a key name
  or application id that another person's connection uses. The bank list is a fixed list in the
  app, checked against a recorded `GET /aspsps` in CI, not fetched (the names are **verify**).
- **Renewal** ("Renew access" on an expiring, needs-renewing or failed card, "Reconnect" on a
  disconnected one) is §3 again: `eb-auth-start`, the bank, `eb-callback`. A callback for a
  connection that had a session or bank accounts is a renewal (`eb_store_session()`): feeds match
  by `identification_hash`, keep their `account_id` and take the new uids; the run is
  `eb-reconsent` with the PSU details. A feed that completed a fetch before starts at today − 89
  (Dublin); a feed the new consent brings for the first time (a new pocket) or one that never
  completed a fetch gets `strategy=longest`, as in an initial pull, and raises
  `unmapped_bank_account`. The connection's `consent_expiring:` and `reconsent:` alerts resolve
  at once; `sync_failed:` resolves with the next ok run as before.
- **`history_gap`**: when the previous `valid_until` (its Dublin date) is before today − 89, the
  owner gets one alert per connection (`history_gap:<connection>`) naming the period, from that
  date to today − 90, and pointing at the bank's CSV export for each linked account; a later
  renewal with a gap rewrites it. The card shows it with "Dismiss"; the callback page names the
  period too. Exactly 89 days raises nothing.
- The previous session is forgotten on renewal, not closed at the bank. **Verify** with the
  sandbox whether old sessions stay open and count against anything.
- **Disconnect** (the card's "Disconnect", tapped twice): `eb-disconnect` (the user's token,
  `{connection_id}`; not the owner → 404) closes the session at Enable Banking with
  `DELETE /sessions/{id}` (a session error code or a 404 counts as already closed; any other
  error answers 502 with the code and changes nothing), then `eb_disconnect_finish()` sets the
  new status `revoked`: session and nonce cleared, `valid_until` = now at the latest (so a later
  Reconnect measures the gap from there), running runs ended as error `disconnected`, and the
  connection's and its feeds' open alerts resolved. Bank accounts, their links, waiting rows and
  every imported row stay. Routine sync, Sync now and `alerts-check` skip `revoked`. A connection
  that never had a session or a bank account is deleted instead ("Remove" on a pending card).
  `disconnect_connection()` is the same without the bank call and refuses a connection that
  still has a session (55000), so the app always goes through the function.
- **`v_connection_health(p_today)`** (data-model.md §5) is what the cards and Claude's monthly
  review read: per feed, the owner, status, `valid_until`, days left, last success, last booked
  date, linked account and budget, waiting rows and open alerts; your own connections' feeds,
  and another person's feed only when it is linked into a budget you belong to. The card is
  amber from 14 days before `valid_until` and red once it has passed; a Household member sees the
  other person's joint feed under "Shared with you", read only.
- Not verified without the sandbox: the `DELETE /sessions` answer and its error codes, that a
  re-consent at the real banks returns new uids with the same `identification_hash`, that a
  bank accepts `date_from` = today − 89 with PSU headers right after consent, the ASPSP names
  and countries, and the old session's fate on renewal.

## 10. Other scheduled jobs

| Job | When (UTC) | Does |
|---|---|---|
| `fx-rates` (M1) | daily 16:30 | ECB daily XML into `fx_rates`; one-off backfill from the ECB Data Portal series for every currency in use |
| `broker-balances` | daily 06:30 | Trading 212 `GET /equity/account/summary` per link; balance adjustment if changed |
| `month-cache` | daily 02:00 | plain SQL in pg_cron, no function |
| `alerts-check` | daily 07:00 | §9 |
| `reap-stale-runs` (M3b) | every 15 minutes | plain SQL in pg_cron: `reap_stale_runs()`, §8 "As built (M3b)" |
| `scheduled-transactions-2310`, `-0010` (2026-10-23) | daily 23:10 and 00:10 | plain SQL in pg_cron: `private.run_scheduled()` with the Europe/Dublin date, so it runs at 00:10 Dublin time in summer and in winter; enters the scheduled transactions due (data-model.md §4 "Scheduled transactions"), job `scheduled` |

Every job writes a `sync_runs` row (`job` column) and is idempotent.

**As built (M6).** Function `broker-balances` (supabase/functions/README.md), SQL in migration
`20261022090200_broker_balances`, schedule in `20261022090300_broker_schedule` (`-- pglite:
skip`; pg_cron job `broker-balances` at `30 6 * * *` posts through pg_net to Vault
`project_url` + `/functions/v1/broker-balances` with `x-cron-secret` from Vault `cron_secret`).
- **Links.** A person links their own off-budget investment account in the app (account
  Settings → Trading 212): a `broker_links` row with themselves as owner, provider `trading212`
  and `secret_prefix` `T212_<slot>` for their household slot (data-model.md §1 decision 13, §3 "M6"). One link per account; a
  prefix another person's link uses is theirs; `delete_broker_link` removes it. The app shows
  `last_balance_at` and `last_error_code`.
- **Run.** `x-cron-secret` first; then `broker_begin(p_today)` opens a `broker-balances` run and
  lists the links of open off-budget accounts. Per link, 5 s apart (the summary endpoint allows
  one call per 5 s): the key and secret are the Edge Function secrets `<prefix>_KEY` and
  `<prefix>_SECRET` (only names matching `^T212_[A-Z0-9]{1,16}$` are read), `GET
  https://live.trading212.com/api/v0/equity/account/summary` with HTTP Basic `key:secret` and a
  20 s timeout; `totalValue` becomes whole cents from its decimal text (half away from zero, no
  float multiplication); a `currency` in the answer must be the account's.
- **Store.** `broker_store_balance(p_run, p_link, p_balance, p_as_of)` locks the account and
  compares with the balance of its rows through the run's date; only a difference writes a row:
  budget-rules.md §9's balance adjustment (payee "Trading 212 Balance", no category, cleared,
  approved, `import_source` `broker_api`). It sets `last_balance_at`, clears `last_error_code` and
  counts `rows_updated` (links read) and `rows_new` (adjustments). Running twice in a day writes
  nothing the second time.
- **Errors.** Per link, as a code on the link (`broker_note_error`) and the run goes on:
  `t212_credentials_missing`, `t212_prefix_invalid`, `t212_unreachable`, `t212_unauthorised` (401/403),
  `t212_rate_limited` (429), `t212_http_5xx`, `t212_http_<status>`, `t212_format`,
  `t212_currency_mismatch`. `broker_finish` ends the run `ok`, `partial` or `error` with the first
  code. Logs go through `_shared/log.ts` (run id, status, count of adjustments, code); never a
  key, secret or body. Answers 200 `{run_id, links, ok, changed, errors, status}`, 500 when the
  run itself fails.
- **Limits.** A Trading 212 key belongs to one Trading 212 account (Invest or Stocks ISA), so
  each person links one account with the two prefixes the app offers; a second one needs a new
  prefix in the insert policy. Tests: `tests/broker-balances-function.test.ts` against PGlite and
  the synthetic `tests/fixtures/trading212/` answers; no call reaches Trading 212 in CI.

## 11. YNAB migration (one-off)

`scripts/migrate-ynab/`, run by the budget's owner with a personal access token in a gitignored `.env`,
loading staging budgets (`is_staging`) until the parity report is clean, then the real ones
on cutover day:

1. `GET /plans/{id}` (full export) and a delta request to recover deleted categories
   **(verify: the API documents deleted entities only in delta requests)**.
2. Create budget, accounts, groups, categories, payees, targets per data-model.md §7.
3. Transactions and lines with `source_id = ynab:<id>`, YNAB's own `import_id` and `flag` in
   `source_ref`, transfer pairs joined through one `transfers` row, `cleared` and `approved`
   kept, kinds from the special payees, deleted rows skipped. Milliunits must divide by 10
   before conversion; otherwise abort.
4. Assignments from every month's non-zero per-category `budgeted`.
5. Per loan account, one `balance_adjustment` where Σ transactions ≠ YNAB's balance (interest).
6. The parity checks of budget-rules.md §16; the report prints diffs, never rows. Any failure
   blocks the cutover; fixes go to the rules or the mapping.
7. A USD account YNAB kept in EUR: a cross-currency transfer from the migrated EUR account to the new
   USD account, priced from the EUR side, then close the old one. The new account is a tracking
   account when the dollars are kept rather than spent, so if the migrated account was
   on-budget the EUR side is categorised, an outflow from the budget (rules §8).
8. The script refuses to reload a budget that holds `enable_banking` or `csv` rows. Bulk loads
   set `app.skip_audit` and write one `bulk` audit row. The YNAB token is revoked after the
   last run; YNAB is read-only from cutover day.

**As built (M2).** `scripts/migrate-ynab` (its README; the commands are in SETUP.md "Add-on 2").
Where it settles what the steps leave open:
- Step 1's delta request is `GET /plans/{id}?last_knowledge_of_server=0`, of which only the
  deleted groups, categories and month categories are kept **(verify on the first real fetch:
  if YNAB returns no deleted entities this way, check 3 shows the missing history)**. The
  export file records `server_knowledge` and the fetch's Europe/Dublin date, the report's
  `today`.
- Step 2: a staging load creates its budget; the cutover loads into the budget the bootstrap
  created and uses its Inflow: Ready to Assign. Row ids are version 5 UUIDs of the budget id and
  the YNAB id, so the report needs only the export and the budget id. Accounts open on the
  export date and keep it as `cutover_on`, which plays `opened_on`'s role in §4 step 0 even
  after the opening date moves: a bank or CSV row dated before it can only claim a migrated row
  and is otherwise held `before_opening` (§4 "The cutover stays the line").
  otherAsset becomes investment when the name says so, else other_asset (editable in the app).
  Accounts closed in YNAB are closed here at a zero balance, otherwise left open with a warning.
  The payees "Starting Balance", "Reconciliation Balance Adjustment" and "Manual Balance
  Adjustment" stay payees, as on the app's own system rows; transfer sides carry none.
  Scheduled transactions are not migrated (budget-rules.md §15).
- Step 3: a transfer whose two YNAB sides have different dates takes the outflow's and the
  other side notes its own in the memo (rules §5); YNAB exports a transfer made from a split
  line with no `transfer_transaction_id` on either half, so such a side pairs with the side in
  the other account that has none either, the opposite amount and the same date; a side whose
  other side is missing becomes a plain row, a split with one live line a plain row, and a category on a transfer between two
  on-budget accounts or on an off-budget row is dropped, each with a warning.
- Step 5: the adjustment is dated the export date, payee "Manual Balance Adjustment", no
  category (Inflow: Ready to Assign on an on-budget loan), `source_id = ynab:adjustment:<YNAB
  account id>`. Any other account whose balance differs from its rows fails check 6 instead.
- Step 6: the load runs the report inside its transaction; a staging load commits whatever it
  says, a cutover with any difference is rolled back. Check 1 compares YNAB's `to_be_budgeted`
  with our `L` (rules §16). Check 3 compares YNAB's month totals
  with ours (with check 2 clean, a difference there is a deleted category's history); check 5
  marks next month's differences after Uncategorised activity; check 7 runs from each target's
  creation month through the current month, ±1 cent on `goal_under_funded` only. Snoozed goals
  migrate without the snooze and join the unsupported ones on the fix-up list.
- Step 7 is the script's `usd-cutover`, so that the move is one audited transaction: the new
  account takes the migrated one's kind, and is off-budget with `--tracking` when chosen,
  an on-budget balance leaving the budget through `--category`.
- Step 8: a staging reload deletes the budget and creates it again under the same id, members
  copied from the real budget of the same name; it is refused for a budget with
  `enable_banking` or `csv` rows, or with a bank account or broker link on its accounts. The
  cutover is refused unless the real budget holds nothing but its Inflow category.
  `delete-staging` removes staging budgets after the cutover. Every write runs as `postgres`.
- **Payee aliases (2026-10-24).** `aliases --budget <uuid> --from <export> --db <ENV>` reads each
  live, non-transfer transaction's `import_payee_name_original` and `import_payee_name` (the
  bank's text before and after YNAB's renaming) and gives its payee, found by its migrated name,
  that text's key (`private.payee_key(text, 'ynab')`) as a `ynab` name key (§5 "Payee
  identity"). A key YNAB gave to more than one payee is left out, as is one that is the payee's
  own key. One transaction as `postgres`, `app.skip_audit` with one `bulk` audit row when
  anything was written, `on conflict do nothing`, so a second run writes nothing; it prints
  counts only. Run once per plan after the cutover load, before the bank's next rows.

## 12. Review screen

One list per budget (`v_review`): unapproved, uncategorised, `needs_review`, stale pending,
held rows, unmapped bank accounts, open alerts. Each row shows `bank_payee_raw`, the clean
payee, the suggested category and why. Approve, categorise, rename and "make a rule" are one
tap. Claude's `v_review` is the same list; the M5 "categorise new transactions" skill works
through it.

M3b actions: a stale pending row has "Dismiss as reverted" (`dismiss_pending()`); a PTSB possible
duplicate has "Same payment" and "Separate payment" (`resolve_possible_duplicate()`) and no
Approve until those are answered, unless the row is unapproved anyway.

**As built (M4).** The Review page adds:
- **Apply rules** (`apply_rules(p_budget)`), saying how many rows changed, and a link to the rules
  page (§7 "As built (M4)").
- **The rules health line** from `rules_health(p_budget, p_today)` (members and their Claude): this
  month's rows approved by rules (the `auto_approved` mark) and rows imported, the transactions on
  `v_review` (a person has to look at them; one count per row whatever the reasons, also split by
  reason), and the five payees with the most imported on-budget rows in the last 90 days that have
  neither a learned default category nor a rule setting one. M4's acceptance count ("fewer than 10
  rows needing a human") is its `needs_human`.
- **Not a transfer** beside "Pick the transfer partner", on the card and in the sheet.
- **Reconciling against the bank** is in the register's Reconcile sheet: when a bank feed is
  linked to the account, its stored balance (`v_connection_health()`: `balance_amount`,
  `balance_type`, `balance_date`) shows with Every Euro's balance on the bank's date
  (`account_balances(p_budget, p_as_of)`) and the difference. A booked type (CLBD, ITBD) is
  compared with the cleared balance through its date, an opening or previous-closing one (OPBD,
  PRCD) through the day before, and an available or expected one (CLAV, ITAV, XPCD), which counts
  pending payments, with the working balance. "Use the bank balance" fills in today's cleared
  balance plus that difference, so the reconciliation stays dated today as budget-rules.md §8
  says and its adjustment is exactly the difference; rows cleared here since the bank's date are
  taken as right.

**Look-alike payees (2026-10-24).** `v_review` lists each open `payee_merges` pair as item
`payee_merge`: `ref_id` the pair, `date` the day it was proposed, `payee_name` the payee that
would go, `detail` the one it would join, `payee_id` and `other_payee_id` the two, and
`similarity`. The answers are `merge_payees()` and `keep_payees_apart()` (§5 "Payee identity").
The app has no card for it yet: its Review page groups the transaction items and held rows and
alerts, and passes over an item without a `transaction_id`, so the new item is invisible there
and breaks nothing. It does count towards the page's 500-item read, and `rules_health()` counts
only items with a `transaction_id`, so it is not part of `needs_human`.

**Categories from history (2026-10-24).** `v_review`'s `rule` column names the signal that
categorised a row (`refund`, `amount_band`, `history`, `mcc`), and two columns are appended (the
app's query names its columns, so it is unchanged): `confidence` (`source_ref.confidence`) and
`suggestions` (`source_ref.suggestions`, the top two `{category_id, confidence}` when history
could not decide; null for split lines and items that are not transactions). `rules_health()`
adds `suggested`: this month's imported rows by signal, how many were approved, how many carry
suggestions, and how many a person corrected. The app shows neither yet.

**Held bank rows (2026-10-22).** A row held before its account opened has "Already in the
budget" and "Import as new" (`resolve_held_row()`, §4 "Migrated history and held rows"); the app
says when the import was refused because the row is older than the starting balance. Other held
rows keep their M3 answers: a future-dated row imports when its day comes, an unmapped feed's
rows when it is linked, a PTSB possible duplicate above. A migrated account's rows from before
its cutover are answered here only; its Account settings counts them and links here
(2026-10-24).

**Matching (2026-10-26).** §4 "Rows the app wrote meet the bank's". Every pending row's card says
"Pending at the bank" and has "Remove" (a second tap confirms; `dismiss_pending()`), stale or not,
and says that a payment that books later comes back as a new row. A `possible_match` row sits under
"Needs a look" with the row it may be beside it (both amounts and dates side by side, then the
entry's payee, category and memo and how much more or less the bank's is), "Same payment" and
"Separate payment", and nothing else (no Approve, category, rename or transfer link) until
answered, since the entry keeps its own category; the CSV preview counts these rows. `v_review` appends `pending` (the row is a pending one) and `match`
(for `possible_match`: the app-made row's `{id, date, amount, payee_name, memo, category_name}`).
The register's edit sheet of a row with `source_ref.matched` says the bank's payment joined it
and offers "Not the same payment" (`unmatch_transaction()`).

## 13. Open points for review

- Three fetches a day at 06:00, 12:00 and 18:00 UTC is the default.
- Auto-approve threshold (3 consistent confirmations, within 3× median) is one setting.
- ±3 days for pending claims and transfer matching, ±1 day for unlinked claims; measure on
  real data in M3. First measure (the first Revolut pull against migrated history):
  ±1 day stays, §4 "Migrated history and held rows".
- Rows the app wrote (2026-10-26): 7 days for typed and scheduled rows, and €2 or 10% for the
  "Same payment" question, are first picks; count the claims and the questions after a month of
  typed rows, and the "Not the same payment" answers.
- Categories from history (2026-10-24): the thresholds (0.9 with three rows to approve, 0.6 to
  assign, 90-day half-life, 12 months, 20 rows, corrections ×3, two corrections exclude) and the
  47 merchant codes are first picks; measure them on the review list after a week of imports.
  The app has no toggle for `auto_approve_from_history` and no buttons for the suggestions yet.
