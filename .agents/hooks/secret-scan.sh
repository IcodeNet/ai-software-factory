#!/bin/sh
# Blocks a commit when a staged file looks like it holds a secret. Exit 0 = clean, 1 = blocked.
set -u

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "secret-scan: not inside a git repository; nothing to scan."; exit 0; }
cd "$ROOT" || exit 1
ALLOWLIST=".agents/hooks/secret-allowlist.txt"

# Same token shapes the review gate rejects (KEYWORD_SECRET_PATTERNS in src/adapters/decision/keyword.ts).
TOKEN_PATTERN='(-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})'
BEARER_PATTERN='[Bb]earer [A-Za-z0-9._~+/=-]{20,}'
ASSIGN_PATTERN='(^|[^A-Za-z])(api[_-]?key|secret|token|password|passwd|pat)["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9._~+/=-]{20,}'
# Obvious test values are not secrets.
SAFE_VALUES='test-|example|fake|placeholder|should-not-leak|changeme|<'

is_allowed() {
  [ -f "$ALLOWLIST" ] || return 1
  grep -v '^[[:space:]]*#' "$ALLOWLIST" | grep -qxF "$1"
}

found=0
files=$(git diff --cached --name-only --diff-filter=ACMR)
for file in $files; do
  case "$file" in
    .env|.env.*)
      if [ "$file" != ".env.example" ]; then
        echo "secret-scan: BLOCKED $file: env files hold real values and must never be committed."
        found=1
        continue
      fi
      ;;
  esac
  if is_allowed "$file"; then continue; fi
  content=$(git show ":$file" 2>/dev/null) || continue
  hits=$(printf '%s\n' "$content" | grep -nE -e "$TOKEN_PATTERN" -e "$BEARER_PATTERN" 2>/dev/null)
  assigns=$(printf '%s\n' "$content" | grep -niE -e "$ASSIGN_PATTERN" 2>/dev/null | grep -viE -e "$SAFE_VALUES")
  for hit in $(printf '%s\n%s\n' "$hits" | cut -d: -f1 | sort -un) $(printf '%s\n' "$assigns" | cut -d: -f1 | sort -un); do
    [ -n "$hit" ] || continue
    echo "secret-scan: BLOCKED $file:$hit looks like a secret."
    found=1
  done
done

if [ "$found" -ne 0 ]; then
  echo "secret-scan: remove the value and load it from the environment instead (see .env.example)."
  echo "secret-scan: if it is a deliberate test fixture, add the path to $ALLOWLIST."
  exit 1
fi
echo "secret-scan: no secrets found in staged files."
exit 0
