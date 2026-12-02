#!/usr/bin/env bash
# Production deploy of a tagged release to Cloudflare Workers (docs/self-host.md §3). No deploy limit, but a release is still a tagged commit on main,
# built and tested here, that the person has seen as a draft first. Usage: tag the commit on main
# (git tag v0.<N>.<patch>), then scripts/release.sh.
set -euo pipefail
cd "$(dirname "$0")/.."
source scripts/lib/deploy-common.sh

require_clean_tree
TAG="$(git describe --exact-match --tags HEAD 2>/dev/null)" || die "HEAD has no tag; tag the release first (git tag v0.<N>.<patch>)"
[[ "$TAG" =~ ^v0\.[0-9]+\.[0-9]+$ ]] || die "tag $TAG is not v0.<N>.<patch>"
git merge-base --is-ancestor HEAD main || die "$TAG is not on main"

build_and_check

echo
echo "About to deploy $TAG to production at $APP_ORIGIN."
confirm "Type the tag to continue: " "$TAG"

# On the terminal, so Wrangler can ask what it needs to (it answers its own questions when piped).
npx wrangler deploy --message "$TAG" --tag "$TAG"
check_live
