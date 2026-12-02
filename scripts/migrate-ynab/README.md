# YNAB migration

The one-off migration of a household's YNAB plans and its parity report (M2; docs/bank-sync.md §11,
data-model.md §7, budget-rules.md §16). The steps to run it for real are in
SETUP.md "Add-on 2". TypeScript run by Node 24 directly (type stripping), no build step.

```bash
node --env-file=scripts/migrate-ynab/.env scripts/migrate-ynab/cli.ts fetch --plan <plan id> --out <file.json>
node scripts/migrate-ynab/cli.ts load   --from <file.json> --budget-name <name> [--staging] --db <ENV_VAR>
node scripts/migrate-ynab/cli.ts report --budget <budget id> --from <file.json> --db <ENV_VAR>
node scripts/migrate-ynab/cli.ts delete-staging --budget <budget id> --db <ENV_VAR>
node scripts/migrate-ynab/cli.ts usd-cutover --budget <budget id> --account <migrated account> --usd <USD balance> --db <ENV_VAR> [--tracking --category <name>]
node scripts/migrate-ynab/cli.ts aliases --budget <budget id> --from <file.json> --db <ENV_VAR>
```

- `fetch` makes two requests to the YNAB API: `GET /plans/{id}` (the full export) and
  `GET /plans/{id}?last_knowledge_of_server=0`, of which it keeps only the deleted category
  groups, categories and month categories. The token comes from `YNAB_TOKEN` (here in the
  gitignored `.env`) and goes only into the Authorization header. The file records the plan,
  the delta, `server_knowledge`, `fetched_at` and `today` (Europe/Dublin); it is written with
  mode 600 and refused inside the repository. Keep it outside iCloud.
- `load` maps the plan (`mapping.ts`) and writes it in one transaction as `postgres`, with
  `app.skip_audit` on and one `bulk` audit row. `--staging` deletes the staging budget of that
  name and recreates it under the same id, members copied from the real budget of the same
  name; it refuses a budget holding `enable_banking` or `csv` rows. Without `--staging` it is
  the cutover: the real budget from `prod-bootstrap.sql` must still be empty. The parity report
  runs inside the transaction; a cutover with any difference is rolled back.
- `report` prints the §16 report again for a loaded budget: differences only, one line each
  (check, month, category or account, field, ours, YNAB's), then PASSED or FAILED, the fix-up
  list (goals the engine cannot reproduce) and warnings. Never rows.
- `delete-staging` removes a staging budget once the cutover is done.
- `usd-cutover` is bank-sync.md §11 step 7 for a USD account that YNAB tracked in
  euros: it opens the real USD account (same kind; on- or off-budget like the old one, or
  off-budget with `--tracking`; opened today), moves the migrated EUR balance into it with one
  transfer priced from the EUR side (the USD side arrives as `--usd` and stores the implied rate,
  rules §12), and closes the migrated account. With `--tracking`, an on-budget balance is an
  outflow from the budget and `--category` names the category it leaves through (rules §8).
  Money kept in dollars and not spent from the budget belongs in a tracking account.
- `aliases` (2026-10-24, docs/bank-sync.md §5 "Payee identity") reads the bank texts YNAB kept
  on imported transactions (`import_payee_name_original`, `import_payee_name`) and makes each
  text's `payee_key` (computed in the database, source `ynab`) a name key in `payee_keys` of the
  payee the transaction has, found in the loaded budget by name. A key YNAB gave to more than
  one payee is left out, and so is one that is already the payee's own key. One transaction as
  `postgres` with `app.skip_audit` on and one `bulk` audit row when anything was written;
  `on conflict do nothing`, so a second run writes nothing. Prints counts, never rows. Run it
  after the cutover load (or on a staging budget), before the first sync for that plan.
- `--db` is the name of an environment variable holding the Postgres URL (session pooler, user
  `postgres`), never the URL. `--today YYYY-MM-DD` overrides the export's date.
- Exit codes: 0 done and clean, 1 differences or a refused load, 2 usage.

Row ids are version 5 UUIDs of the budget id and the YNAB id, so the report finds each row from
the export alone and a staging reload writes the same ids. Accounts open on the export date,
which therefore acts as the cutover date in `import_rows()`' before-opening hold.

Files: `cli.ts` (commands), `ynab.ts` (API types, the export file, fetch), `mapping.ts` (YNAB →
rows, goals → targets), `load.ts` (writes, reload, refusals), `report.ts` (§16), `aliases.ts`
(bank texts → payee keys), `db.ts` (node-postgres, or PGlite in tests). Tests: `tests/migrate-ynab/` on the synthetic export in
`tests/fixtures/ynab/` (see `tests/fixtures/README.md`), run by `npm test`.
