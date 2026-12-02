# Setting up your own Every Euro

This is the playbook for one household's instance: a Supabase project (the database, logins and
scheduled jobs) and a Cloudflare Worker (the app's address), both on free plans. A coding agent
can run almost all of it: open this repository in Claude Code (or another agent that reads
`AGENTS.md`) and say "set up my instance". The agent follows `.claude/skills/setup-instance/`,
which walks through this file. You do the three things in "Before you start", answer its
questions, and type a few secrets into your own terminal when it asks. No secret goes into the
chat at any point.

What you need: a Mac, Linux or Windows with WSL; Node 22.18 or later, or Node 24 (recommended;
Node 23 and 25 are not supported by the test runner); git; an email address for each person;
about an hour. On Windows, clone the repository inside WSL's own home folder (`~/…`), never
under `/mnt/c`: the scripts need Linux line endings and file modes.

`docs/self-host.md` is the reference behind these steps (what `instance.json` holds, the Worker,
deploys). `node scripts/setup.ts doctor` shows at any time what is done and what is left.

## Before you start (you, about 15 minutes)

Three things only you can do, because they need your accounts and your browser.

1. **Create the Supabase project.** Sign up at supabase.com (free plan, two projects at most per
   account) and create a project in the region nearest you. For the database password, press
   "Generate a password" (letters and digits only) and save it in your password manager. Then
   note two public values the agent will ask for: the project ref (the 20 letters in the
   dashboard's address, `supabase.com/dashboard/project/<ref>`) and the publishable key
   (Project Settings → API Keys, `sb_publishable_…`). Never copy the `service_role` or
   `sb_secret_…` key anywhere except the prompt in step 3.
2. **Create the Cloudflare account.** Sign up at cloudflare.com (free), open Workers & Pages once
   and choose your `workers.dev` subdomain. The app will live at
   `https://every-euro.<your subdomain>.workers.dev` (the first part is the Worker's name; you can
   change it).
3. **Sign the tools in and store the database password**, in your own terminal (not inside the
   agent), from the repository folder:

   ```bash
   npm ci && npm --prefix app ci
   npx --yes supabase login
   npx wrangler login
   scripts/setup-secrets.sh db
   ```

   The last command first asks for the connection string the dashboard shows under Connect →
   Session pooler; paste it as it is, with `[YOUR-PASSWORD]` still in it (it is not a secret,
   and the script checks it before going on). It then asks for the database
   password and, optionally, the service role key (Project Settings → API Keys), without showing
   what you type, and writes them to `~/.config/every-euro/setup.env` (mode 600, outside the
   repository). With the service role key the agent creates everyone's logins; without it you
   create them in the dashboard when it asks. Optional: save the Supabase CA certificate
   (Project Settings → Database → SSL Configuration) as `~/.config/every-euro/supabase-ca.crt`
   before this step, so the setup verifies the server it talks to, not only encrypts.

## Core setup (the agent, about 20 minutes)

The agent asks you for the public values, then runs each step and shows you the result. The
commands are here so you can follow along or run them yourself.

1. **Check the machine.** `node scripts/setup.ts doctor --offline` lists what is done (`ok`),
   left (`todo`) or wrong (`FAIL`).
2. **Describe the household.** `setup.local.json` (gitignored) is a copy of
   `setup.example.json` with your values:
   - `workerName` and `workersSubdomain` (or `appOrigin` for an address of your own),
     `supabaseProjectRef`, `supabasePublishableKey`, `contactEmail` (printed on the app's privacy
     and terms pages, which anyone with the address can open, so use one you are happy to show),
     and optionally `appName`.
   - `members`: one to four people, each with a `slot` (1 to 4, fixed for good: it names their
     database role and their key secrets), a `displayName` and the `email` they sign in with.
   - `budgets`: each with a `name`, a `currency` (EUR, GBP, USD, …), the `memberSlots` who see
     it and optionally `starterCategories` (`true` by default: 13 common categories in four
     groups, added to an empty budget; set `false` only if you want an empty category list).
     A budget with one member is private; with several, shared, and everyone in it has the same
     rights.
3. **Write the instance.** `node scripts/setup.ts init --config setup.local.json` writes
   `instance.json` and every file generated from it, and checks the result can be deployed.
4. **Create the database.** With the access from step 3 of "Before you start":

   ```bash
   scripts/with-setup-env.sh npx --yes supabase link --project-ref <ref>
   scripts/with-setup-env.sh npx --yes supabase db push --yes
   scripts/with-setup-env.sh npx --yes supabase config push --yes
   ```

   `db push` applies every migration (tables, the budget engine, row-level security, the
   scheduled jobs); `config push` applies the Auth settings in `supabase/config.toml` (sign-ups
   off, the app's address as Site URL). `--yes` answers the CLI's own question, because an
   agent cannot type into it; the agent asks you before it runs each one. `npx supabase` is the
   version pinned in `package.json`.
5. **The scheduled jobs' secret.** `scripts/with-setup-env.sh node scripts/setup.ts vault
   --db-env SETUP_DB_URL` stores a new random cron secret and the project's address in Supabase
   Vault (where the scheduled jobs read them) and in `supabase/.env.secrets` (mode 600,
   gitignored).
6. **The Edge Functions.** `npx --yes supabase secrets set --env-file supabase/.env.secrets`,
   then `npx --yes supabase functions deploy --use-api` (`--use-api` bundles them on Supabase's
   side, so Docker is not needed). The exchange-rate job runs from now on; the bank
   functions wait until Add-on 1.
7. **The people and budgets.** `scripts/with-setup-env.sh node scripts/setup.ts bootstrap
   --config setup.local.json --db-env SETUP_DB_URL`. With the service role key stored, it
   creates the missing logins with a random first password each, written to
   `setup.credentials.local.txt` (mode 600, gitignored). Without it, it lists the addresses to
   add in the dashboard (Authentication → Users → Add user, "Auto Confirm User" on) and stops;
   run it again afterwards. Then it sets each person's slot, creates the budgets and
   memberships, and prints each budget with its members. Running it again changes nothing
   that is already right; it never removes a membership.
8. **Commit the instance.** `git add -A && git commit -m "Configure the instance"`: the deploy
   refuses an unclean tree. If `git config user.email` prints nothing, git has no identity yet;
   set your own (`git config user.name …`, `git config user.email …`) or commit with
   `git -c user.name="Every Euro setup" -c user.email=setup@example.invalid commit -m …`.
   Only public values are committed (`instance.json` and its copies); `setup.local.json` and
   every secret file are gitignored. Keep the household's copy in a private repository (or only
   on this computer): a public one would show your app's address, project ref and contact
   address to anyone (docs/self-host.md §1). GitHub does not let a fork of a public repository
   be private, so make a private copy instead of a fork if you push it anywhere.
9. **Deploy the app.** `npm run deploy` (an agent runs `npm run deploy -- --yes` after asking
   you; the `--` is needed): runs every test, builds, deploys to your Worker and checks the live
   address answers.
10. **Check everything.** `scripts/with-setup-env.sh node scripts/setup.ts doctor --live --db-env
    SETUP_DB_URL` asks the live app, the Auth settings and the database.
11. **Hand over the first passwords.** Give each person their line from
    `setup.credentials.local.txt` in person or through a password manager, then delete the
    file. Each person opens the app's address, signs in, chooses a new password (12 characters
    or more) and, on a phone, adds it to the home screen (Safari: Share → Add to Home Screen).

You can now budget by hand and import bank CSV files (Import in the app; AIB, Bank of Ireland,
PTSB and Revolut are built in, and the `add-csv-bank` skill adds another bank from one export's
header line). Everything below is optional.

**Several currencies.** An account in another currency than its budget needs that currency's ECB
rates. The daily job loads each day's rates from now on; for older transactions, load the
history once (the cron secret goes from the file into the request without being shown):

```bash
node --env-file=supabase/.env.secrets -e "fetch(process.argv[1] + '/functions/v1/fx-rates?backfill=1', {method: 'POST', headers: {'x-cron-secret': process.env.CRON_SECRET}}).then(async r => console.log(r.status, await r.text()))" "$(node scripts/instance.ts --get supabaseUrl)"
```

## Add-on 1: Enable Banking (automatic bank sync)

CSV import works without this. Enable Banking connects to European banks under PSD2; in its
"restricted production" mode it is free for personal use, but only for accounts the
application's own owner links, so **each person registers their own application** (docs/research.md
§1). For each person who wants bank sync:

1. They sign up at enablebanking.com and, in the Control Panel, register a production
   application in restricted mode. Its redirect URL is `<app address>/auth/callback` (for
   example `https://every-euro.<subdomain>.workers.dev/auth/callback`). They let the browser
   generate the key and keep the downloaded `.pem` file. Then they link their own bank accounts
   to the application in the Control Panel.
2. On the computer with this repository: `node scripts/setup.ts eb-key --slot <their slot>
   --pem <path to the .pem>` writes the key as `EB_PRIVATE_KEY_<slot>_B64` into
   `supabase/.env.secrets`. Then `npx --yes supabase secrets set --env-file
   supabase/.env.secrets`. Store the `.pem` in a password manager or delete it.
3. In the app, the person opens Settings → Bank connections → Add connection, picks the bank,
   pastes the application id (a UUID from the Control Panel; not a secret) and connects. The
   list shows the Irish banks and Revolut; for any other bank choose "Another bank" and type
   its name and country exactly as Enable Banking lists them. The
   bank's pages open; afterwards the full history arrives and each bank account is linked to an
   account in one of their budgets.

Sync runs three times a day; consents last up to 180 days and the app warns before they end. A
person's key works only for their own connections: the database refuses another slot's key.

## Add-on 2: Migrating from YNAB (optional)

Skip this section unless you already use YNAB and want to bring your past history across. New
households do not need YNAB at all.

The YNAB API's one-call export goes into a staging budget, a parity report compares every month
with YNAB's numbers, and once it is clean the same export loads into the real budget
(`scripts/migrate-ynab/README.md`, docs/bank-sync.md §11).

1. The budget it goes into exists (Core setup step 7) and holds no accounts or transactions yet
   (if it has untouched starter categories from setup, the cutover replaces them).
2. In your own terminal: `scripts/setup-secrets.sh ynab token` asks for a YNAB personal access
   token (YNAB → Account Settings → Developer Settings) and writes
   `scripts/migrate-ynab/.env` (mode 600, gitignored).
3. Fetch the plan, to a file outside the repository (and outside iCloud or Dropbox):

   ```bash
   node --env-file=scripts/migrate-ynab/.env scripts/migrate-ynab/cli.ts fetch --plan <plan id> --out ~/every-euro-exports/<name>.json
   ```

   The plan id is in YNAB's address when the plan is open (`app.ynab.com/<plan id>/budget`).
4. Load it into staging and read the report (differences only; exit code 1 if there are any):

   ```bash
   scripts/with-setup-env.sh node scripts/migrate-ynab/cli.ts load --from ~/every-euro-exports/<name>.json --budget-name "<budget name>" --staging --db SETUP_DB_URL
   ```

   Fix what it lists (usually in YNAB), fetch again and reload until it says PASSED. The
   fix-up list names goals the engine cannot reproduce; set those targets by hand later.
5. The cutover: the same `load` without `--staging` (refused unless the report is clean), then
   `aliases --budget <id> --from <file> --db SETUP_DB_URL` (YNAB's bank texts become payee
   aliases), then `delete-staging --budget <staging id> --db SETUP_DB_URL`. Revoke the YNAB
   token and delete the export file.

## Add-on 3: Agent access to your budget (claude_m1 … claude_m4)

Each person's coding agent can read their own budgets, the private ones and the shared ones and
nothing else, through their own database role `claude_m<slot>` under the same row-level
security as the app. It can change things only through a few audited functions, each after the
person says yes. For each person who wants it, on their own computer:

1. `scripts/claude-role-password.sh claude_m<slot>` makes a password, stores it in the macOS
   keychain (or, on Linux and WSL, `~/.config/every-euro/claude-claude_m<slot>.pass`, mode 600)
   and prints one line: `alter role … password 'SCRAM-SHA-256$…';`. That line is a verifier,
   not the password.
2. The instance owner pastes that line into the Supabase dashboard's SQL editor (SQL Editor,
   New query) and runs it once. The line is not a secret, so the person can send it to the
   owner; it cannot be turned back into the password.
3. The person adds the two MCP servers to Claude Code as docs/db-guide.md §8 shows (uv, the
   Supabase CA certificate, the pooler host), restarts Claude Code and checks with `/mcp`.

From then on the analysis skills in `.claude/skills/` work: `monthly-review`,
`categorise-new-transactions`, `reconcile-help`, `csv-import-help`. A role is paused with
`alter role claude_m<slot> nologin;` and its password replaced with `--rotate`.

## Add-on 4: Trading 212 balances

For a Trading 212 Invest or Stocks ISA account tracked off-budget, the app can update its
balance daily from the official API (read-only; its terms allow personal use).

1. The person creates an API key in the Trading 212 app (Settings → API) with read access to
   the account.
2. In their own terminal: `scripts/setup-secrets.sh t212 <slot>` asks for the key and secret
   and writes `T212_<slot>_KEY` and `T212_<slot>_SECRET` into `supabase/.env.secrets`; then
   `scripts/with-setup-env.sh npx --yes supabase secrets set --env-file supabase/.env.secrets`.
3. In the app, open the off-budget investment account's settings sheet; under Trading 212,
   choose whose key it uses and link it.

## Upgrading from upstream

Your copy keeps its own `instance.json`; everything else follows upstream. Once, if your clone
has no `upstream` remote yet (`git remote -v`):

```bash
git remote add upstream https://github.com/sparecraft/every-euro.git
```

Then, for each upgrade:

```bash
git fetch upstream
git merge upstream/main
```

If the merge conflicts on `instance.json` or a file generated from it (`wrangler.jsonc`,
`supabase/config.toml`, `supabase/functions/_shared/instance.ts`, `app/public/privacy.html`,
`app/public/terms.html`), keep your `instance.json` and run `node scripts/instance.ts --write`
to regenerate the rest. Then:

```bash
npm ci && npm --prefix app ci && npm test
scripts/with-setup-env.sh npx --yes supabase db push --yes
npx --yes supabase functions deploy --use-api
npm run deploy
```

Migrations are forward-only, so `db push` applies only the new ones. Read the release notes
first: a new Edge Function secret or a new add-on step is listed there.

## Backups

Supabase's free plan keeps no backups you can restore yourself, so the instance owner keeps
them. Once a month, or before an upgrade:

```bash
mkdir -p ~/every-euro-backups
scripts/with-setup-env.sh npx --yes supabase db dump --data-only -f ~/every-euro-backups/data-$(date +%F).sql
scripts/with-setup-env.sh npx --yes supabase db dump -f ~/every-euro-backups/schema-$(date +%F).sql
```

`db dump` may need Docker running on some CLI versions; if it says so, start Docker Desktop
(or OrbStack) and run it again. Keep the files outside the repository (they hold every
transaction) and somewhere encrypted. The app
also exports a budget's transactions, months and categories as CSV files (Export, in the menu;
More → Export on a phone) for anyone in it.
