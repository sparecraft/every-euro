# Every Euro

Zero-based (envelope) budgeting for one household of one to four people, on your own free
Supabase and Cloudflare accounts. Every euro you have gets a job (`docs/budget-rules.md`,
tested on 56 worked examples).

- **Private and shared budgets.** Each person has their own budgets; the household can share
  budgets in which everyone has equal rights. Budgets are independent: nothing in one budget
  touches another.
- **Phone first.** An installable web app (PWA) that works offline for quick entry, with wider
  tables on a desktop.
- **Bank data your way.** CSV import from AIB, Bank of Ireland, PTSB and Revolut, with a
  preview before anything is saved (another bank's format is one small adapter). Optional
  automatic sync through Enable Banking, free for personal use, where each person connects
  their own accounts.
- **Several currencies**, at the ECB's daily rates with a per-transaction override.
- **Ready out of the box.** New budgets start with common categories you can rename, reorder or
  hide (and if you previously used YNAB, an optional importer brings your history across with a
  parity check).
- **No AI inside the app.** If you want analysis, your own coding agent (Claude Code or
  another) connects to the database as your own read-only role and sees only your budgets.

## Set it up

Open this repository in Claude Code and say "set up my instance". The agent follows
[SETUP.md](SETUP.md): you create two free accounts (Supabase and Cloudflare), sign in two
command-line tools and type your database password into a hidden prompt; the agent does the
rest and asks before each step that changes anything. Without an agent, SETUP.md is a manual
you can follow command by command. About an hour in all.

## Who can see what

- Each person sees their own budgets and the shared ones they are in, in the app and through
  their agent. The database enforces this with row-level security.
- **The instance owner, whoever owns the Supabase project, can see everything** through the
  Supabase dashboard, as the operator of any service can. Choose an owner everyone in the
  household trusts, or run one instance per person.
- Bank credentials never reach the app: you sign in on your bank's own pages, and the bank
  sends account data through Enable Banking. Keys and passwords live only in Supabase's secret
  store, your keychain or mode-600 files on your own computer; nothing secret is in this
  repository, and `npm run check:sanitised` checks that it stays so.

## Limits to know about

- Built in Ireland: budget dates follow Europe/Dublin time, and the bank list and CSV adapters
  are Irish banks and Revolut. Other European banks work through "Another bank" and a new CSV
  adapter (`.claude/skills/add-csv-bank/`).
- Free plans have limits: Supabase pauses a project after a week with no activity (the app
  pings it daily), and its free plan keeps no backups you can restore yourself (SETUP.md
  "Backups").
- Logins are email and password only, made by the instance owner; there are no sign-ups,
  emails or password-reset links.

## Develop

Node 24 (`.nvmrc`; 22.18 or later works). The repository root holds the database engine, the
setup CLI and their tests; `app/` holds the web app.

```bash
npm ci && npm test
npm --prefix app ci && npm --prefix app test
npm --prefix app run dev
```

`npm test` boots PGlite (Postgres 17 in WebAssembly, no Docker), applies every migration and
runs the engine examples, the privilege and row-level-security tests, the Edge Functions on
synthetic fixtures, the setup CLI and the YNAB migration. The app's tests run in jsdom against
a mocked Supabase client. `npm --prefix app run dev` serves the app at http://localhost:5173
(it shows "Not configured" until `app/.env.local` points it at a Supabase project;
`app/.env.example` shows how). [CONTRIBUTING.md](CONTRIBUTING.md) has the rest.

Where things are: `AGENTS.md` (the rules and architecture, for people and coding agents),
`docs/` (the specification: budget rules, data model, bank sync, the agent's database guide,
self-hosting), `supabase/` (migrations, Edge Functions), `app/` (the web app), `scripts/`
(setup, deploy, the YNAB migration), `.claude/skills/` (setup and analysis skills).

## Licence

GNU Affero General Public License v3.0 only (`AGPL-3.0-only`). See [LICENSE](LICENSE).
