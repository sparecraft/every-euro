#!/usr/bin/env bash
# An agent database role's password (SETUP.md "Add-on 3"; docs/data-model.md §3; docs/db-guide.md
# §8). Each person runs it on their own computer, for their own role (claude_m<their slot>), in
# their own terminal (never inside an agent session):
#
#   scripts/claude-role-password.sh claude_m1             # the first time
#   scripts/claude-role-password.sh claude_m1 --rotate    # a new password replacing the old
#
# 1. Generates a password from 32 random bytes (openssl rand -hex 32: 64 hex characters, safe in
#    a connection string without encoding).
# 2. Stores it where scripts/claude-role-secret.sh reads it:
#      macOS          the login keychain, service every-euro-claude-<role>, account <role>
#                     (`security -i` reads the command on stdin, so the password is never in a
#                     process's arguments); read back once to check
#      Linux, WSL, …  ${XDG_CONFIG_HOME:-~/.config}/every-euro/claude-<role>.pass, created mode
#                     600 in a mode-700 directory (umask 077; printf is a builtin)
#    EVERY_EURO_SECRET_STORE=keychain|file overrides the choice.
# 3. Computes its SCRAM-SHA-256 verifier locally with scripts/lib/scram.mjs (RFC 5802/7677, 4096
#    iterations, a random 16-byte salt: exactly what Postgres stores for a password), the
#    password going to it on stdin.
# 4. Prints on stdout only `alter role <role> password 'SCRAM-SHA-256$…';`, for the instance owner
#    to run as postgres (it can be piped straight into psql); on stderr, the connection string
#    template and the next steps. The verifier is not the password and logs nobody in.
# The password is never printed or logged.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd -P)"

usage() {
  echo "usage: scripts/claude-role-password.sh claude_m1|claude_m2|claude_m3|claude_m4 [--rotate]" >&2
  exit 2
}
[[ $# -ge 1 && $# -le 2 ]] || usage
role="$1"
mode="${2:-}"
case "$role" in claude_m1 | claude_m2 | claude_m3 | claude_m4) ;; *) usage ;; esac
case "$mode" in "" | --rotate) ;; *) usage ;; esac

die() {
  echo "claude-role-password: $*" >&2
  exit 1
}

store="${EVERY_EURO_SECRET_STORE:-}"
if [[ -z "$store" ]]; then
  if [[ "$(uname -s)" == Darwin ]] && command -v security >/dev/null 2>&1; then store='keychain'; else store='file'; fi
fi
case "$store" in keychain | file) ;; *) echo "claude-role-password: EVERY_EURO_SECRET_STORE must be keychain or file" >&2; exit 2 ;; esac

tools=(openssl node)
[[ "$store" == keychain ]] && tools+=(security)
for tool in "${tools[@]}"; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
done

service="every-euro-claude-$role"
dir="${XDG_CONFIG_HOME:-$HOME/.config}/every-euro"
file="$dir/claude-$role.pass"
# The project ref from instance.json (the template's placeholder reads as a hint)
project_ref="$(node "$here/instance.ts" --get supabaseUrl | sed -E 's#^https://([^.]+)\.supabase\.co/?$#\1#')"

if [[ "$store" == keychain ]]; then
  security find-generic-password -s "$service" -a "$role" >/dev/null 2>&1 && exists=1 || exists=0
  where="your login keychain (service $service, account $role)"
else
  [[ -f "$file" ]] && exists=1 || exists=0
  where="$file (mode 600)"
fi
if [[ "$exists" == 1 && "$mode" != --rotate ]]; then
  die "a password for $role is already stored in $where; run again with --rotate to replace it"
fi

password="$(openssl rand -hex 32)"
[[ "$password" =~ ^[0-9a-f]{64}$ ]] || die "openssl rand did not return 32 random bytes"

if [[ "$store" == keychain ]]; then
  # printf is a builtin, and security -i reads the command on stdin: no argument list holds it
  printf 'add-generic-password -U -s %s -a %s -w %s\n' "$service" "$role" "$password" | security -i >/dev/null 2>&1 || true
  stored="$(security find-generic-password -s "$service" -a "$role" -w 2>/dev/null || true)"
else
  (
    umask 077
    mkdir -p "$dir"
    chmod 700 "$dir"
    tmp="$(mktemp "$dir/.claude-$role.XXXXXX")"
    printf '%s\n' "$password" >"$tmp"
    mv -f "$tmp" "$file"
    chmod 600 "$file"
  ) || die "could not write $file"
  stored="$(head -n 1 "$file" 2>/dev/null || true)"
fi
if [[ "$stored" != "$password" ]]; then
  die "could not store the password in $where"
fi
unset stored

verifier="$(printf '%s' "$password" | node "$here/lib/scram.mjs")"
unset password
if [[ ! "$verifier" =~ ^SCRAM-SHA-256\$4096:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$ ]]; then
  die "the verifier was not computed"
fi

printf "alter role %s password '%s';\n" "$role" "$verifier"

cat >&2 <<EOF

The password for $role is in $where;
the line above is its SCRAM verifier, not the password. Next (SETUP.md "Add-on 3"):

1. The instance owner pastes that line into the Supabase dashboard's SQL editor and runs it
   once. If you are not the owner, send them the line (it is not a secret) and delete your copy.
2. The connection string for $role (the MCP servers use it without ":<password>" and read the
   password through scripts/claude-role-secret.sh; docs/db-guide.md section 8.2):
     postgresql://$role.$project_ref:<password>@<pooler host>:5432/postgres?sslmode=verify-full
   Read the host from the Supabase dashboard: Connect, Session pooler (port 5432). With
   verify-full, add &sslrootcert= and the path of the Supabase CA certificate.
EOF
