---
name: setup-instance
description: Set up, check or upgrade a household's own Every Euro instance (Supabase project, Cloudflare Worker, logins, budgets, optional bank sync, YNAB migration, agent roles, Trading 212) by following SETUP.md with the setup CLI. Use when someone says "set up my instance", "install Every Euro", "deploy my own copy", "add my partner", "connect my bank", "upgrade from upstream" or asks what is left to set up.
---

# Set up an Every Euro instance

You run SETUP.md for the person, one step at a time, with `scripts/setup.ts` and the scripts it
names. SETUP.md is the source; this file is how to run it safely. Read SETUP.md first.

## Secrets: the one rule that never bends

Never ask the person to paste a password, key or token into the chat. Not the database
password, the service role key, an Enable Banking `.pem`, a Trading 212 key, a YNAB token, a
first sign-in password, or anything that looks like one. If they paste one anyway, stop, tell
them to rotate it (SETUP.md says where), and do not repeat it.

Secrets reach the tools only in these ways:
- The person runs `scripts/setup-secrets.sh db '<session pooler string>'`,
  `scripts/setup-secrets.sh t212 <slot>` or `scripts/setup-secrets.sh ynab token` **in their
  own terminal**. These prompt without echo. Give them the exact command and wait for "done".
- You run commands through `scripts/with-setup-env.sh …`, which puts the stored database access
  into that one command's environment, and pass `--db-env SETUP_DB_URL` (the variable's name,
  never its value).
- `node scripts/setup.ts eb-key --slot N --pem <path>` reads a `.pem` the person names. You pass
  the path; you never open the file.

Never open, print, `cat`, `grep` or `Read` `supabase/.env.secrets`, `setup.credentials.local.txt`,
`scripts/migrate-ynab/.env`, `*.pem` or anything under `~/.config/every-euro/`. Never put a
secret on a command line, in `instance.json`, in a commit or in a log. The setup CLI prints names
and counts only; if any output ever shows a secret, stop and tell the person to rotate it.

## How to run it

1. Start with `node scripts/setup.ts doctor --offline` and tell the person, in plain words, what
   is done and what is left. Run it again whenever you are unsure where things stand.
2. If "Before you start" is not done (doctor says `todo` for the setup database access, or a
   sign-in is missing), list the three human steps from SETUP.md with their exact commands and
   wait. Do not try to sign in for them. To check the sign-ins: `npx --yes supabase projects
   list` lists their projects only when the Supabase CLI is signed in, and `npx wrangler whoami`
   names the Cloudflare account. Both print account names, no secrets.
3. Ask for the public values in one message: the app's name if not "Every Euro", the Worker
   name and workers.dev subdomain, the Supabase project ref and publishable key
   (`sb_publishable_…`; it is public), a contact email for the privacy page, and for each
   person a display name, sign-in email and slot (1–4), then the budgets: name, currency and who
   is in each (starter categories are on by default; do not bring up YNAB unless the person
   mentions it).
   These are not secrets. If a value looks like a secret key (`sb_secret_`, `service_role`, a
   JWT), refuse it and explain.
4. Write `setup.local.json` from `setup.example.json` with those values, show it, and run
   `node scripts/setup.ts init --config setup.local.json`. Fix whatever it lists.
5. Continue through SETUP.md "Core setup" in order. Before each command that changes the live
   project (`supabase db push`, `config push`, `functions deploy`, `secrets set`, `bootstrap`,
   `npm run deploy`), say what it will do in one sentence and get a yes. Show each command's
   result in a line or two.
6. After the deploy, run `doctor --live` and walk through anything not `ok`.
7. Tell the instance owner to hand over the first passwords from
   `setup.credentials.local.txt` in person or through a password manager, and then delete the
   file. Do not read it, and do not offer to send it.
8. Offer the optional add-ons once, briefly: automatic European bank sync (Add-on 1), agent
   budget analysis (Add-on 3) and Trading 212 balances (Add-on 4) — plus importing history from
   YNAB (Add-on 2) only if they mention moving from another budgeting app. CSV import and manual
   entry already work without any add-on.

## Facts to keep straight

- The app was built in Ireland: budget dates follow Europe/Dublin time, and the built-in bank
  list and CSV adapters are Irish banks and Revolut. Say so early to a household elsewhere;
  their bank works through "Another bank" (Add-on 1) and a new CSV adapter (`add-csv-bank`).
- The Supabase and Wrangler CLIs ask questions an agent cannot answer, so the commands carry
  `--yes` (`db push --yes`, `config push --yes`, `npm run deploy -- --yes`). That makes the
  person's yes in the chat, before each command, the only confirmation; never skip it.

- A member's slot (1–4) is permanent: it names their agent role `claude_m<slot>`, their Enable
  Banking key secret `EB_PRIVATE_KEY_<slot>_B64` and their Trading 212 secrets `T212_<slot>_*`.
  The database refuses one member's connection using another member's key.
- Each person who wants bank sync registers their own Enable Banking application and links only
  their own accounts (the provider's terms). One person cannot do it for another.
- The bootstrap is safe to run again. It adds and corrects things but never removes a
  membership, and it refuses to change a budget's currency.
- Budgets are independent. A shared budget is one budget with several members, not a link
  between private budgets.
- `npm run deploy` needs a clean tree. Commit `instance.json` and its generated copies first; they
  hold public values only.
- Migrations reach the database only through `supabase db push`. Never edit an applied
  migration and never run DDL by hand.
- Upgrading: SETUP.md "Upgrading from upstream". On a merge conflict in `instance.json` or its
  copies, keep the household's `instance.json` and run `node scripts/instance.ts --write`.

## When something fails

Read the error and the matching SETUP.md step, explain it in a sentence, and propose one fix. If
the fix needs the person's browser or a secret, give them the exact step. Never work around row-
level security, a refused key or a failing check. Those refusals protect a member's data.
