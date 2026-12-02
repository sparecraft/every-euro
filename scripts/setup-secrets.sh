#!/usr/bin/env bash
# Asks for a secret without showing it and hands it to the setup CLI in the environment, so it
# never reaches a chat, a command line or the shell history (SETUP.md). Run it in your own
# terminal, never inside an agent session:
#
#   scripts/setup-secrets.sh db ['<pooler string>']     the database password (and, optionally, the
#                                                       service role key) → ~/.config/every-euro/setup.env;
#                                                       the string is the dashboard's Connect → Session
#                                                       pooler one, [YOUR-PASSWORD] left in it
#                                                       (asked for when not given; it is not secret)
#   scripts/setup-secrets.sh t212 <slot>                a member's Trading 212 API key and secret
#                                                       → supabase/.env.secrets
#   scripts/setup-secrets.sh ynab token                 a YNAB personal access token
#                                                       → scripts/migrate-ynab/.env (mode 600)
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd -P)"

usage() {
  echo "usage: scripts/setup-secrets.sh db ['<session pooler string>'] | t212 <slot 1-4> | ynab token" >&2
  exit 2
}
[[ $# -eq 2 || ( $# -eq 1 && "${1:-}" == db ) ]] || usage

ask() { # ask <variable> <prompt>: reads one line with echo off; the prompt goes to stderr
  local value
  printf '%s' "$2" >&2
  IFS= read -rs value || true
  printf '\n' >&2
  printf -v "$1" '%s' "$value"
}

case "$1" in
  db)
    pooler="${2:-}"
    if [[ -z "$pooler" ]]; then
      # not a secret, so it is shown as it is typed or pasted
      printf '%s' 'Session pooler connection string (dashboard: Connect, Session pooler), [YOUR-PASSWORD] left in it: ' >&2
      IFS= read -r pooler || true
    fi
    # the string is checked before anything secret is asked for
    node "$here/setup.ts" db-env --pooler-url "$pooler" --check-only || exit 1
    ask SUPABASE_DB_PASSWORD 'Database password (Project Settings → Database): '
    [[ -n "$SUPABASE_DB_PASSWORD" ]] || { echo "setup-secrets: no password given" >&2; exit 1; }
    ask SUPABASE_SERVICE_ROLE_KEY 'Service role key, to create the logins (Enter to skip; Project Settings → API Keys): '
    export SUPABASE_DB_PASSWORD SUPABASE_SERVICE_ROLE_KEY
    exec node "$here/setup.ts" db-env --pooler-url "$pooler"
    ;;
  t212)
    ask T212_API_KEY 'Trading 212 API key (Settings → API in the app): '
    ask T212_API_SECRET 'Trading 212 API secret: '
    export T212_API_KEY T212_API_SECRET
    cd "$here/.."
    exec node "$here/setup.ts" t212-key --slot "$2"
    ;;
  ynab)
    [[ "$2" == token ]] || usage
    ask YNAB_TOKEN 'YNAB personal access token (YNAB: Account Settings → Developer Settings): '
    [[ "$YNAB_TOKEN" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "setup-secrets: that does not look like a YNAB token; nothing written" >&2; exit 1; }
    ( umask 077; printf 'YNAB_TOKEN=%s\n' "$YNAB_TOKEN" >"$here/migrate-ynab/.env" )
    chmod 600 "$here/migrate-ynab/.env"
    echo "YNAB_TOKEN written to scripts/migrate-ynab/.env (mode 600, gitignored). Revoke the token in YNAB after the cutover." >&2
    ;;
  *) usage ;;
esac
