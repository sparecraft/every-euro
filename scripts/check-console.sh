#!/usr/bin/env bash
# Edge Functions log only through supabase/functions/_shared/log.ts (docs/bank-sync.md §2):
# function logs are kept for a day and must never hold bank payloads, codes or session ids.
set -euo pipefail
cd "$(dirname "$0")/.."

hits="$(grep -rn 'console\.' supabase/functions \
          --include='*.ts' --include='*.mts' --include='*.tsx' --include='*.js' --include='*.mjs' \
        | grep -v '^supabase/functions/_shared/log\.ts:' || true)"
if [[ -n "$hits" ]]; then
  echo "console. outside supabase/functions/_shared/log.ts; use log() from _shared/log.ts:" >&2
  echo "$hits" >&2
  exit 1
fi
echo "check-console: ok"
