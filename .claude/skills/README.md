# Project skills

Two kinds, both plain Markdown any coding agent can follow.

**Instance setup and contributing** (no database access needed):

- `setup-instance`: set up or upgrade an Every Euro instance from a fresh fork, following
  `SETUP.md` with the setup CLI (`scripts/setup.ts`); never asks for a secret in chat.
- `add-csv-bank`: add a CSV adapter for a bank Every Euro does not read yet, from the file's
  header line and a few invented rows.

**Budget analysis** against the database, as the member's own agent role (`claude_m<slot>`),
each built on `docs/db-guide.md` and ending with what to show the person:

- `categorise-new-transactions`: one budget's review list, grouped by payee, categories proposed
  from history, applied with `set_category` and `approve`, rules offered for repeats.
- `monthly-review`: a month of one budget, a shared budget's contributions, sync health, three moves.
- `reconcile-help`: an account against the bank's balance, uncleared rows, the adjustment.
- `csv-import-help`: which adapter reads a file, the dry run's counts, held rows.

Every SQL block in the analysis skills runs in CI as `claude_m1` on synthetic data
(`engine/tests/claude-docs.test.ts`). They read the person's own budgets and the shared budgets
they belong to, never another member's private budget.
