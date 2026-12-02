#!/usr/bin/env bash
# The zero-leak gate: no personal names, handles, infrastructure ids, home-directory paths, real
# Supabase keys or project addresses, or personal email addresses in anything git would publish.
# The work is in check-sanitised.mjs, which holds its token list only as hashes.
#   scripts/check-sanitised.sh             the working tree (npm test and CI run this)
#   scripts/check-sanitised.sh --history   also every commit message and every past file version
set -euo pipefail
exec node "$(dirname "$0")/check-sanitised.mjs" "$@"
