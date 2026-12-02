#!/usr/bin/env bash
# Draft deploy for testing (docs/self-host.md §3): a new version of
# the Worker with its own Version URL, the live site untouched, the cron not moved. Same checks
# as release.sh except that the commit needs no tag. Works only once the Worker has been deployed
# (scripts/release.sh); Cloudflare refuses a first upload as a version. Version URLs are public: the app behind them needs a login, and the Edge Functions' CORS
# keeps the bank flow to the live address.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib/deploy-common.sh

require_clean_tree
build_and_check

npx wrangler versions upload --message "draft $(git describe --tags --always)"
