#!/usr/bin/env bash
# Prints the password of one agent database role (claude_m1 … claude_m4) on stdout, for the
# Postgres MCP server's start command (docs/db-guide.md §8.2). Never run it where its output is
# shown: in a terminal or an agent's chat, the password would end up in the scrollback or log.
#
# Where the password lives (scripts/claude-role-password.sh put it there):
#   macOS           the login keychain, service every-euro-claude-<role>, account <role>
#   Linux, WSL, …   ${XDG_CONFIG_HOME:-~/.config}/every-euro/claude-<role>.pass, mode 600
# EVERY_EURO_SECRET_STORE=keychain|file overrides the choice (tests, or a Mac that prefers the file).
set -euo pipefail

role="${1:-}"
case "$role" in
  claude_m1 | claude_m2 | claude_m3 | claude_m4) ;;
  *)
    echo "usage: scripts/claude-role-secret.sh claude_m1|claude_m2|claude_m3|claude_m4" >&2
    exit 2
    ;;
esac

store="${EVERY_EURO_SECRET_STORE:-}"
if [[ -z "$store" ]]; then
  if [[ "$(uname -s)" == Darwin ]] && command -v security >/dev/null 2>&1; then store='keychain'; else store='file'; fi
fi

case "$store" in
  keychain)
    exec security find-generic-password -s "every-euro-claude-$role" -a "$role" -w
    ;;
  file)
    file="${XDG_CONFIG_HOME:-$HOME/.config}/every-euro/claude-$role.pass"
    if [[ ! -f "$file" ]]; then
      echo "claude-role-secret: no password file $file; run scripts/claude-role-password.sh $role" >&2
      exit 1
    fi
    # group and others must have no access (ls is the one permission reader macOS and Linux share)
    # shellcheck disable=SC2012
    if [[ "$(ls -ld "$file" | cut -c5-10)" != "------" ]]; then
      echo "claude-role-secret: $file is readable by others; chmod 600 it" >&2
      exit 1
    fi
    exec cat "$file"
    ;;
  *)
    echo "claude-role-secret: EVERY_EURO_SECRET_STORE must be keychain or file" >&2
    exit 2
    ;;
esac
