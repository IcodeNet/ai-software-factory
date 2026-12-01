#!/bin/sh
# Reports vendor names outside the allowed paths. Informational by default; --strict exits 1 on any hit.
set -u

STRICT=0
[ "${1:-}" = "--strict" ] && STRICT=1

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || ROOT=$(pwd)
cd "$ROOT" || exit 1
ALLOWLIST=".agents/hooks/vendor-allowlist.txt"
VENDORS='anthropic|openai|openrouter|ollama|litellm|deepinfra|claude|codex|scion|jev|hermes|qwen|microsoft|foundry|github|azure'
PATTERN="(^|[^A-Za-z])($VENDORS)([^A-Za-z]|$)"

is_allowed() {
  [ -f "$ALLOWLIST" ] || return 1
  set -f
  for glob in $(grep -v '^[[:space:]]*#' "$ALLOWLIST"); do
    # shellcheck disable=SC2254
    case "$1" in $glob) set +f; return 0 ;; esac
  done
  set +f
  return 1
}

if git rev-parse --git-dir >/dev/null 2>&1; then
  files=$(git ls-files -co --exclude-standard)
else
  files=$(find . -type f -not -path './node_modules/*' -not -path './dist/*' -not -path './.git/*' -not -path './.notes/*' | sed 's|^\./||')
fi

hits=0
for file in $files; do
  [ -f "$file" ] || continue
  if is_allowed "$file"; then continue; fi
  matches=$(grep -nIiE -e "$PATTERN" "$file" 2>/dev/null) || continue
  count=$(printf '%s\n' "$matches" | wc -l | tr -d ' ')
  hits=$((hits + count))
  printf '%s\n' "$matches" | head -3 | sed "s|^|vendor-name-check: $file:|" | cut -c1-160
  [ "$count" -gt 3 ] && echo "vendor-name-check: $file: ...and $((count - 3)) more"
done

if [ "$hits" -eq 0 ]; then
  echo "vendor-name-check: no vendor names outside the allowed paths."
  exit 0
fi
echo "vendor-name-check: $hits line(s) name a vendor outside src/adapters/**. Move the name into an adapter, or allow the path in $ALLOWLIST."
if [ "$STRICT" -eq 1 ]; then exit 1; fi
echo "vendor-name-check: informational only. Run with --strict to fail."
exit 0
