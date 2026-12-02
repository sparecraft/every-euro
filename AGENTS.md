# Every Euro: instructions for coding agents

Every Euro is a self-hosted, zero-based (envelope) budgeting PWA for one household of one to four
people. Each member has private budgets and the household can share budgets; bank sync goes
through Enable Banking (optional), CSV import is an equal path, and there is no AI inside the
app: analysis happens in a coding agent connected to the database under row-level security.
The docs in `docs/` are the spec.

## Which of three jobs you are doing

Work out which one the person wants before anything else; each has its own guide.

1. **Instance setup and upgrade** ("set up my instance", "add my partner", "connect my bank",
   "upgrade"). Follow `.claude/skills/setup-instance/` and `SETUP.md`. You run the setup CLI
   (`scripts/setup.ts`) and the deploy script; the person does the browser sign-ups and types
   every secret into their own terminal through `scripts/setup-secrets.sh`. You never see a
   secret, and you change the live project only after a yes for each step.
2. **Budget analysis and help** ("how did we do this month?", "categorise the new
   transactions", "why does my balance differ?"). You are connected as the person's own
   database role `claude_m<slot>` (SETUP.md "Add-on 3"). Start from `docs/db-guide.md`; the
   analysis skills are `monthly-review`, `categorise-new-transactions`, `reconcile-help` and
   `csv-import-help`. You see only the budgets the person belongs to; never look for, ask for
   or guess another member's private budget. Writes go only through the audited functions, each
   after the person's yes.
3. **Contributing to the code** (a bug, a feature, a new CSV bank). `CONTRIBUTING.md`; the
   rules below; `add-csv-bank` for a new bank. Every change keeps `npm test`,
   `npm --prefix app test`, the app build and `npm run check:sanitised` green.

If you are not sure which, ask in one sentence.

## Hard rules

- **No real financial data in the repo.** No transactions, balances, IBANs, bank identifiers,
  YNAB exports or database dumps. Fixtures are synthetic (`tests/fixtures/`). Anonymised bank
  CSV samples mean headers plus a few invented rows; real exports stay outside the repo and
  sessions read only their header line.
- **Secrets never enter git, chat, logs or the frontend.** Enable Banking keys, Trading 212
  keys, the cron secret, the service role key, the database password and the agent roles'
  passwords live only in Supabase Edge Function secrets, the macOS keychain or a `chmod 600`
  file under `~/.config/every-euro/`, or gitignored files (`supabase/.env.secrets`,
  `setup.local.json`, `setup.credentials.local.txt`). Never read `*.pem`, `.env*`,
  `supabase/.env.secrets`, `setup.credentials.local.txt`, `scripts/migrate-ynab/.env` or
  anything under `~/.config/every-euro/`: tools load them (`scripts/with-setup-env.sh`,
  `node --env-file=`, `supabase secrets set --env-file`) without their values entering the
  session. Cloudflare and `instance.json` hold public values only. Never ask a person to paste
  a password or key into chat; `scripts/setup-secrets.sh` asks for it in their own terminal.
- **No personal data in the repo.** `npm test` and CI run `scripts/check-sanitised.sh`, which
  fails on personal names, home-directory paths, real Supabase keys and project addresses, and
  personal email addresses. Use `Alice`, `Bob`, `example.test` and the template values.
- **Budgets are independent, exactly as in YNAB.** Nothing links a row in one budget to a row
  in another; composite foreign keys enforce it, and transfer matching is scoped by
  `budget_id`.
- **budget-rules.md is law.** Every number the engine produces traces to a rule there; a
  change of behaviour starts with the document and its examples.

## Settled decisions

1. **Own app, free tiers:** Cloudflare Workers (static PWA, one daily cron) + Supabase
   (Postgres, Auth, Edge Functions, pg_cron). `instance.json` holds the instance's public
   values (app name and address, Supabase project, Worker name, contact address);
   `node scripts/instance.ts --write` copies them everywhere they are needed (docs/self-host.md).
2. **Bank data via Enable Banking restricted production mode**, one application per member
   (the terms require the linking user to own the accounts). Member slot `N` stores its key as
   the Edge Function secret `EB_PRIVATE_KEY_N_B64`.
3. **The budget engine is SQL** (`budget_months()`, `category_months()`, window functions,
   `security definer` with one membership check, explicit `p_today`), tested against the 56
   examples in `docs/budget-rules.md` with PGlite. The app renders server numbers.
4. **Frontend: React 19 + Vite + TypeScript, TanStack Query and Router, Tailwind,
   vite-plugin-pwa, supabase-js.** Static hosting only. Phone-first; desktop is the same app
   with wider tables.
5. **Auth: one to four pre-created email+password users, sign-ups disabled, no email flows,**
   since Supabase's built-in email only delivers to project team members. Passwords ≥ 12
   characters, forced change at first sign-in, "sign out everywhere" in settings. All OAuth
   providers off, Site URL = the app's origin. Password resets are done by the instance owner
   in the dashboard.
6. **Privacy: personal budgets are private; shared budgets have equal rights.** Access is
   budget membership enforced by RLS. The developer path (dashboard, `postgres`, dumps) belongs
   to whoever owns the Supabase project and sees everything; members' privacy from each other
   is enforced at the app and agent layers. A member's consent to another member's analysis is
   a membership the bootstrap adds.
7. **Agent access is per member and read-only by default:** member slot `N` (1–4) has the
   Postgres role `claude_mN` over the session-mode pooler, identified by `session_user` (never
   by the JWT setting, which a SQL session could spoof), under the same RLS. Writes only through
   the `security definer` functions in `docs/data-model.md` §4, all audited and each after the
   person's yes. Never assignments directly, amounts, accounts or memberships.
8. **YNAB history migrates** through the API's one-call export into staging budgets until the
   parity report is clean (`scripts/migrate-ynab`); the report is the engine's acceptance test.
9. **CSV import is a first-class path:** parsed in the browser by per-bank adapters
   (`app/src/import/`), fed to the same SQL procedure as bank sync, previewed before commit.
10. **Multi-currency accounts are supported**, on- or off-budget at creation, budget-currency
    amounts per transaction at the ECB rate with a per-row override.
11. **Bank callback needs no session.** iOS returns the bank's redirect to Safari, not the
    installed app, so `/auth/callback` posts `code` and a single-use `state` nonce to the Edge
    Function. Edge Functions verify user tokens in-function; cron-driven ones require a shared
    cron secret.
12. **Keep-alive:** the Worker's daily cron (03:41 UTC) and an optional GitHub Actions schedule
    (06:17 UTC) both call the `heartbeat()` RPC, so a free project is not paused.

## Architecture

```
iPhone/desktop PWA (React, static on Cloudflare Workers)
   │ supabase-js: PostgREST + RPC (engine, import_rows, assign…) + Realtime + Auth
   ▼
Supabase project ─ Postgres 17: tables, RLS, engine, write functions, views, audit
   │ pg_cron ─► pg_net (+cron secret) ─► Edge Functions: eb-sync, fx-rates, broker-balances, alerts-check
   │ pg_cron ─► plain SQL: month-cache, scheduled transactions
   │ Edge Functions (user token): eb-auth-start, eb-sync-now · (nonce): eb-callback
   ▼
Enable Banking API (one application per member) · ECB rates · Trading 212
Worker cron + GitHub Actions schedule ─► heartbeat() (publishable key only)
Coding agent (member N) ─ claude_mN ─ session pooler, RLS, read-only + audited write functions
```

## Repo structure

```
AGENTS.md  CLAUDE.md  README.md  SETUP.md  CONTRIBUTING.md  docs/
supabase/      config.toml, migrations/, functions/<name>/index.ts, functions/_shared/,
               seed/prod-bootstrap.sql.example
engine/tests/  vitest + PGlite: shim.sql (auth schema, roles), one test per budget-rules example
app/           Vite React PWA: src/ (import/<bank>.ts adapters), public/ (generated legal pages)
cloudflare/    worker.ts (daily heartbeat, 404s), instance.ts (checks instance.json, makes the headers)
instance.json  the instance's public values; wrangler.jsonc
scripts/       setup.ts (init, db-env, bootstrap, vault, eb-key, t212-key, doctor), setup-secrets.sh,
               with-setup-env.sh, instance.ts, deploy.sh, release.sh, draft.sh, check-sanitised.sh,
               claude-role-password.sh, claude-role-secret.sh, migrate-ynab/
tests/         Worker, instance, Edge Function, setup CLI and YNAB migration tests; fixtures/
.claude/       skills/, settings.json (allowlist)
```

## Conventions

- Migrations: `supabase/migrations/<timestamp>_<topic>.sql`, forward-only, each with a comment
  naming the doc section it implements; files starting `-- pglite: skip` are not loaded by the
  test harness and must contain only extensions, cron schedules, vault and publication
  statements. Applied to a live project only through `supabase db push`.
- Tests: `engine/tests` is the contract; a failing example blocks a merge. Fixtures
  `ex<NN>-<slug>.json`. Each migration run re-executes the privilege, RLS and view tests. Edge
  Functions get unit tests with synthetic Mock ASPSP fixtures. RPC parameters are named `p_*`
  (PostgREST matches by name).
- Money: `bigint` cents end to end; the app formats with `Intl.NumberFormat('en-IE')`. Dates:
  `YYYY-MM-DD`, Europe/Dublin, no time of day in budget data. Rounding in SQL on `numeric`.
- Logging: Edge Functions log only through `_shared/log.ts`; no bank payloads, codes, session
  ids or states anywhere; CI greps for stray `console.` (`npm run check:console`).
- Commits: small, one topic, imperative subject. `instance.json` changes go with
  `node scripts/instance.ts --write`; CI runs `--check`.
- Secrets: `supabase secrets set --env-file supabase/.env.secrets` (gitignored, written by
  `scripts/setup.ts vault` and `eb-key`); keys as base64 PKCS#8; `CRON_SECRET` also in Vault for
  pg_cron. Database URLs reach the setup CLI through an environment variable it names
  (`--db-env`), never on the command line.
- Egress and credits: agent queries filter and `limit`; never `select * from v_transactions`.
- When something in `docs/research.md` is older than six months, re-check it before relying on
  it; record the new date.
