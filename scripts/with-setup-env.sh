#!/usr/bin/env bash
# Runs one command with the setup's database access in its environment (SETUP.md "Core setup"):
# SETUP_DB_URL, SUPABASE_DB_PASSWORD and, if stored, SUPABASE_SERVICE_ROLE_KEY, from the mode-600
# file scripts/setup-secrets.sh db wrote. The values go into the command's environment only; this
# prints none of them, and an agent uses it instead of opening the file.
#
#   scripts/with-setup-env.sh npx --yes supabase db push --yes
#   scripts/with-setup-env.sh node scripts/setup.ts bootstrap --config setup.local.json --db-env SETUP_DB_URL
#
# Only two kinds of command are run: `node <script file> …` and `npx [--yes] supabase …`. A shell,
# `env`, `printenv` or `node -e` would print the values, so they are refused.
set -euo pipefail

usage() {
  echo "usage: scripts/with-setup-env.sh node <script> [args…] | npx [--yes] supabase [args…]" >&2
  exit 2
}
[[ $# -ge 2 ]] || usage
case "$1" in
  node) [[ "$2" != -* ]] || usage ;;
  npx)
    pkg="$2"
    [[ "$pkg" == --yes && $# -ge 3 ]] && pkg="$3"
    [[ "$pkg" == supabase ]] || usage
    ;;
  *) usage ;;
esac
file="${XDG_CONFIG_HOME:-$HOME/.config}/every-euro/setup.env"
if [[ ! -f "$file" ]]; then
  echo "with-setup-env: $file does not exist yet; the person runs scripts/setup-secrets.sh db in their own terminal (SETUP.md \"Before you start\")" >&2
  exit 1
fi
# shellcheck disable=SC2012
perms="$(ls -l "$file" | cut -c5-10)"
[[ "$perms" == "------" ]] || { echo "with-setup-env: $file is readable by others; chmod 600 it" >&2; exit 1; }
set -a
# shellcheck disable=SC1090
. "$file"
set +a
exec "$@"
