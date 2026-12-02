# Contributing

Thank you for helping. Every Euro handles a household's money, so the rules below are strict
and the tests are the contract.

## Before you open a pull request

```bash
npm ci && npm test
npm --prefix app ci && npm --prefix app test && npm --prefix app run build
npm run check:console
npm run check:sanitised
node scripts/instance.ts --check
```

All six must pass; CI runs the same. A change to the budget numbers starts in
`docs/budget-rules.md` with a worked example and its fixture in `engine/tests/fixtures/`, then
the SQL. Migrations are new files only (`supabase/migrations/<timestamp>_<topic>.sql`, with a
comment naming the doc section). Never edit one that has been released.

## No real data, no secrets, no personal details

- Fixtures are invented: made-up shops, round amounts, `Alice`, `Bob`, `example.test`. Never
  commit a real bank export, a YNAB export, a database dump, an IBAN or a balance, not even
  "anonymised". For a new CSV format, the header line of a real export is enough; invent the
  rows (`.claude/skills/add-csv-bank/`).
- Never commit a key, a password, a token or a real Supabase project address. The template
  values in `instance.json` stay as they are in pull requests.
- `npm run check:sanitised` fails on home-directory paths, real-looking Supabase keys and
  project addresses, personal email addresses and the names on its list. If it flags your
  change, fix the change, not the check. `npm run check:sanitised -- --history` scans every
  commit in the history.

## How the pieces fit

`AGENTS.md` is the short version of the architecture and the settled decisions; read it first.
`docs/` is the specification. The budget engine is SQL (`budget_months()`,
`category_months()`) and the app only renders its numbers. Access is budget membership under
row-level security; a new table or view needs an isolation rule, and `engine/tests/rls.test.ts`
fails without one. The coding agents' roles (`claude_m1` … `claude_m4`) have exact grant lists
in `engine/tests/privileges.test.ts`.

## The engine tests

Each example in `docs/budget-rules.md` is a fixture `engine/tests/fixtures/ex<NN>-<slug>.json`:
the inputs (accounts, categories, transactions, transfers, splits, assignments, targets, rates,
`today`) and every number the example states, in euros with two decimals. A fixture can
`extend` `fixture-a.json`, `fixture-b.json` or an earlier example ("Fixture A plus …"), and can
list `steps`, the example's write path ("then delete the transfer", "with Feb assigned 200.00"),
which run as the budget's user through the write functions or the column grants the app has
(register edits in the reference steps write as a writer does: owner privileges, user claims).
`engine/tests/examples.test.ts` loads each into its own budget, calls `budget_months()`,
`category_months()` and `account_balances()` as the budget's member, compares the stated
fields after the load and after every step, and checks the §2 balance invariant for every
month each time. The engine itself is in `supabase/migrations/` like everything else.

The other test files: `triggers.test.ts` (every rejection of the transfer, split, account,
category, pricing and audit triggers), `write-functions.test.ts` (data-model.md §4),
`register-functions.test.ts` (the M1b register and account writers; Examples 23, 24 and 32 run
through the RPCs and must match the reference steps), `bootstrap.test.ts`
(`supabase/seed/prod-bootstrap.sql.example`, run twice), `import.test.ts` (M1c: `import_rows()`,
its dry run, holds, twins, Revolut pending/REVERTED/Fee rows, payee rules, learning, transfer
matching inside one budget, `apply_rules()`, `normalise_payee()`),
`rls.test.ts` (each login and each Claude role sees exactly its budgets in every table and
view; a new relation without an isolation rule fails it) and `privileges.test.ts` (the exact
grant lists per role, the Claude roles' included), `household-slots.test.ts` (member slots 1–4: their key and role names, each member refused the others'). M5: `claude-workflows.test.ts` (Claude's
writes audited as `claude:<role>`, `v_transactions`' `auto_approved`, `v_contributions`) and
`claude-docs.test.ts` (every SQL block of `docs/db-guide.md` and `.claude/skills/` runs as
`claude_m1`; the MCP setup snippet runs against stand-ins). `seed.ts` is their synthetic
world: three logins, four budgets.

## Style

- Plain, literal English in code, comments, docs and messages; the app speaks to people, so no
  internal identifiers in its text.
- Money is `bigint` cents end to end; dates are `YYYY-MM-DD` with no time of day.
- Edge Functions log only through `supabase/functions/_shared/log.ts`, and never a bank payload,
  code, session id or state.
- Commits: one topic each, imperative subject ("Add a CSV adapter for N26").

## Reporting a security problem

Please do not open a public issue for a security problem. Use the repository's private
vulnerability reporting (Security → Report a vulnerability) instead.
