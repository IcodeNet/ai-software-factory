#!/bin/sh
# Blocks a commit when a staged file looks like it holds a secret. Exit 0 = clean, 1 = blocked.
set -u

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || { echo "secret-scan: not inside a git repository; nothing to scan."; exit 0; }
cd "$ROOT" || exit 1
ALLOWLIST=".agents/hooks/secret-allowlist.txt"

# Same token shapes the review gate rejects (KEYWORD_SECRET_PATTERNS in src/adapters/decision/keyword.ts).
TOKEN_PATTERN='(-----BEGIN [A-Z ]*PRIVATE KEY-----|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,}|sk-ant-[A-Za-z0-9-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})'
# Key names a value is assigned to. `_?authtoken` and `_auth` cover npm's .npmrc lines
# (//registry.npmjs.org/:_authToken=...), where a letter comes before `token`. `npmauthtoken` and `npmauthident`
# cover Yarn's .yarnrc.yml (npmAuthIdent is a base64 user:password, Yarn's form of npm's `_auth`).
KEY_NAMES='(api[_-]?key|_?authtoken|npmauthtoken|npmauthident|_auth|secret|token|password|passwd|pat)'
BEARER_PATTERN='[Bb]earer [A-Za-z0-9._~+/=-]{20,}'
ASSIGN_PATTERN='(^|[^A-Za-z])'"$KEY_NAMES"'["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9._~+/=-]{20,}'
# In a source-code file (.ts, .tsx, .js, .mjs, .cjs) an unquoted value that is a name or a dotted property path
# (token: host.credentials.observer) is code, not a value. In any other file (YAML, shell, .npmrc, .properties)
# an unquoted value is the literal secret, so this exemption does not apply there.
CODE_REFERENCE='^[^A-Za-z]?'"$KEY_NAMES"'["'"'"']?[[:space:]]*[:=][[:space:]]*[A-Za-z][A-Za-z0-9_$.]*$'
# ...unless part of it looks random: 16 or more letters and digits in a row, with at least two digits.
RANDOM_RUN='[A-Za-z0-9]{16,}'
# Obvious test values are not secrets.
SAFE_VALUES='test-|example|fake|placeholder|should-not-leak|changeme|<'

# Prints the numbers of lines that assign a value to a key name, skipping lines that hold an obvious test value
# and, in source-code files only, lines where every assignment is a code reference.
# $1 is the file content; $2 is "code" for a source-code file, anything else otherwise.
assign_lines() {
  code_file=$2
  printf '%s\n' "$1" | grep -niE -e "$ASSIGN_PATTERN" 2>/dev/null | grep -viE -e "$SAFE_VALUES" | while IFS= read -r numbered; do
    printf '%s\n' "${numbered#*:}" | grep -oiE -e "$ASSIGN_PATTERN" | while IFS= read -r text; do
      if [ "$code_file" = code ] && printf '%s\n' "$text" | grep -qiE -e "$CODE_REFERENCE" && ! looks_random "$text"; then continue; fi
      echo "${numbered%%:*}"
      break
    done
  done
}

looks_random() {
  printf '%s\n' "$1" | grep -oE -e "$RANDOM_RUN" | grep -qE '[0-9].*[0-9]'
}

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
  case "$file" in
    *.ts|*.tsx|*.js|*.mjs|*.cjs) kind=code ;;
    *) kind=other ;;
  esac
  hits=$(printf '%s\n' "$content" | grep -nE -e "$TOKEN_PATTERN" -e "$BEARER_PATTERN" 2>/dev/null)
  for hit in $( (printf '%s\n' "$hits" | cut -d: -f1; assign_lines "$content" "$kind") | sort -un); do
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
