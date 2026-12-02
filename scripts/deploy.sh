#!/usr/bin/env bash
# Deploy this checkout to your own Cloudflare Worker (docs/self-host.md §3; SETUP.md "Core setup").
# For self-hosters: no tag needed. From a clean tree it installs exactly, runs every test, checks
# that instance.json holds real values and that its copies agree, builds app/dist, runs
# `npx wrangler deploy` and checks that the live address serves this build, its legal pages and
# the bank callback. Run `npx wrangler login` once first.
#
#   npm run deploy               asks you to type "deploy" before Wrangler runs
#   npm run deploy -- --yes      no question (an agent that has already asked you, or CI)
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib/deploy-common.sh

yes=0
for arg in "$@"; do
  case "$arg" in
    --yes) yes=1 ;;
    *) die "usage: scripts/deploy.sh [--yes]" ;;
  esac
done

require_clean_tree
build_and_check

echo
echo "About to deploy $(git rev-parse --short HEAD) to $APP_ORIGIN (Worker $(node scripts/instance.ts --get workerName))."
if [[ "$yes" != 1 ]]; then
  confirm "Type deploy to continue: " deploy
fi

npx wrangler deploy --message "deploy $(git rev-parse --short HEAD)"
check_live
for path in /privacy /terms /auth/callback; do
  curl -fsS --max-time 10 -o /dev/null "$APP_ORIGIN$path" || die "$APP_ORIGIN$path does not answer"
done
echo "Pages ok: /privacy, /terms, /auth/callback"
