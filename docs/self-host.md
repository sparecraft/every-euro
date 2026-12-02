# Self-hosting: the instance config, the Worker and deploys

How one Every Euro instance is described, built and deployed. `SETUP.md` is the step-by-step
playbook; this file is the reference behind it.

## 1. `instance.json`

`instance.json` at the repo root holds the instance's **public values only**; a secret never goes
in it. The repository ships the template:

```json
{
  "appName": "Every Euro",
  "appOrigin": "https://every-euro.choose-a-subdomain.workers.dev",
  "formerOrigins": [],
  "supabaseUrl": "https://your-project-ref.supabase.co",
  "supabasePublishableKey": "sb_publishable_placeholder",
  "workerName": "every-euro",
  "contactEmail": "CONTACT_EMAIL"
}
```

- `appName` (optional, default "Every Euro"): the name on the legal pages and the installed app.
- `appOrigin`: the app's one address. CORS, the bank callback (`<appOrigin>/auth/callback`) and
  the Auth site URL follow it. A workers.dev address is `<workerName>.<your subdomain>.workers.dev`.
- `formerOrigins`: addresses the app has moved away from, still allowed by CORS until every
  phone has moved; empty otherwise.
- `supabaseUrl`, `supabasePublishableKey`: the project's address and its publishable key
  (`sb_publishable_…`), which is public by design: it is in every page's JavaScript, and
  row-level security protects the data. Never a `sb_secret_…` or service-role key.
- `workerName`: the Cloudflare Worker's name.
- `contactEmail` (optional): the operator's address on the legal pages.

The four template values (`choose-a-subdomain`, `your-project-ref`, `sb_publishable_placeholder`,
`CONTACT_EMAIL`) are valid for the tests and `--check`, and refused by `--deployable`, so nothing
is deployed from the template. `node scripts/setup.ts init` writes the real values from
`setup.local.json`.

On a fork the real `instance.json` is committed: its values are public, and the generated files
must match it in CI. Keep that fork private if you would rather not publish your contact address
and project ref.

### Where its values go

The rule: whatever can read or import it does; a file a tool reads by itself keeps a literal
value that a check compares with it. `node scripts/instance.ts --write` regenerates every copy
in one command.

- **Read directly.** `cloudflare/worker.ts` imports it (Wrangler bundles the JSON), so the
  Worker has no vars for a deploy to delete. The Vite build reads it: `dist/_headers` (the CSP's
  `connect-src` from `supabaseUrl`, https and wss), the app's Supabase URL and key, and the
  installed app's name. A production build ignores `VITE_SUPABASE_*`, so a laptop's
  `app/.env.local` cannot win at deploy; only the dev server reads it (to point at a local
  Supabase). The keep-alive workflow reads it after a checkout. Scripts and tests read it.
- **Generated.** `supabase/functions/_shared/instance.ts` (`APP_ORIGIN`, `FORMER_ORIGINS`),
  because the Edge Function bundle cannot read files outside `supabase/functions`;
  `app/public/privacy.html` and `app/public/terms.html`, from `appName` and `contactEmail`.
- **Literal.** `supabase/config.toml` `site_url` equals `appOrigin`; `wrangler.jsonc` `name`
  equals `workerName`, which for a workers.dev address must be its first label.

`node scripts/instance.ts --check` (CI, `npm test`, the deploy scripts) fails on any copy that
differs; `--deployable` also fails on any template value left; `--get <key>` prints one value
for shell scripts.

## 2. The Worker

`wrangler.jsonc` serves `app/dist` as static assets with single-page-application fallback and
runs `cloudflare/worker.ts` for two things only:

- `scheduled()`: the daily keep-alive (03:41 UTC), a call to the `heartbeat()` RPC with the
  publishable key. A free Supabase project with no activity for a week is paused, and a paused
  project stops the bank sync.
- `fetch()`, which sees only requests that match no file and are not page loads: `/assets/*`
  answers a plain 404 (an old hashed chunk); any other `GET` that accepts `text/html` gets the
  app (with its security headers); anything else 404.

`observability` is off: the bank callback's address carries the bank's code and state
(bank-sync.md §2), which must not land in request logs. The headers on every file come from
`dist/_headers`, which the Vite build writes from the same code (`cloudflare/instance.ts`).

## 3. Deploys

- **Self-hosters: `npm run deploy`** (`scripts/deploy.sh`). From a clean tree: installs, runs
  every test, `instance.ts --deployable`, builds `app/dist`, `npx wrangler deploy`, then checks
  that the live address serves this build's `index.html`, `/privacy`, `/terms` and
  `/auth/callback`. No tag needed. Run `npx wrangler login` once first.
- **Maintainers cutting a tagged release:** `scripts/release.sh` (a commit on `main` tagged
  `v0.<N>.<patch>`, typed confirmation) and `scripts/draft.sh` (`wrangler versions upload`: a
  new version at its own Version URL, the live site untouched; works once the Worker has been
  deployed).

Never link the repository to a build service: every deploy goes through these scripts, which
refuse while `instance.json` or its copies disagree or hold template values, and while the
legal pages still say `CONTACT_EMAIL`. Migrations reach the database only through
`supabase db push`.

## 4. Keep-alive from GitHub (optional)

`.github/workflows/keepalive.yml` pings `heartbeat()` daily at 06:17 UTC as a second,
independent keep-alive. It reads the repository variables `SUPABASE_URL` and
`SUPABASE_PUBLISHABLE_KEY` if your fork sets them, else `instance.json`; on the template's
placeholder it logs "Template instance.json detected — skipping keep-alive." and succeeds.
GitHub disables schedules after 60 days without repository activity.

## 5. Moving to a new address

Put the new address in `appOrigin` and the old one in `formerOrigins`, run
`node scripts/instance.ts --write`, then `supabase config push`, redeploy the browser-facing Edge
Functions (`eb-auth-start`, `eb-callback`, `eb-sync-now`, `eb-disconnect`) and `npm run deploy`.
Add the new `/auth/callback` to every member's Enable Banking application before the move.
Once every phone uses the new address, empty `formerOrigins` and repeat.
