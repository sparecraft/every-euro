# shellcheck shell=bash
# Shared by scripts/release.sh, scripts/draft.sh and scripts/deploy.sh
# (docs/self-host.md §3). Sourced, not run.

die() { echo "${0##*/}: $*" >&2; exit 1; }

require_clean_tree() {
  [[ -z "$(git status --porcelain)" ]] || die "the working tree has changes or untracked files; commit or remove them first"
}

# instance.json's copies agree with it and the address is no longer the placeholder; then its
# values for the scripts.
require_instance() {
  node scripts/instance.ts --deployable || die "fix instance.json or its copies first"
  APP_ORIGIN="$(node scripts/instance.ts --get appOrigin)"
}

# Exact installs, every test, the console and instance checks, the app build, then the output it
# must have.
build_and_check() {
  npm ci
  npm test
  scripts/check-console.sh
  require_instance
  npm --prefix app ci
  npm --prefix app run build
  local f
  for f in index.html privacy.html terms.html sw.js _headers; do
    [[ -f "app/dist/$f" ]] || die "app/dist/$f is missing after the build"
  done
  if grep -q 'CONTACT_EMAIL' app/dist/privacy.html app/dist/terms.html; then
    die "app/public/privacy.html and terms.html still say CONTACT_EMAIL; put the contact address in first"
  fi
}

# The person types a word to go ahead; without a terminal there is nobody to ask.
confirm() {
  local answer
  read -r -p "$1" answer || die "needs a terminal to confirm; nothing deployed"
  [[ "$answer" == "$2" ]] || die "not confirmed; nothing deployed"
}

# After a deploy, instance.json's address must serve this build's index.html: if Cloudflare put
# the Worker anywhere else, the Edge Functions' CORS and the bank callback point elsewhere.
check_live() {
  for _ in 1 2 3 4 5 6; do
    if curl -fsS --max-time 10 "$APP_ORIGIN/" | cmp -s - app/dist/index.html; then
      echo "Live at $APP_ORIGIN"
      return 0
    fi
    sleep 5
  done
  die "$APP_ORIGIN does not serve this build; compare the address Wrangler printed with instance.json's appOrigin (docs/self-host.md §1)"
}
