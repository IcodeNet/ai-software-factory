#!/bin/sh
# Warns when source changed but no doc did. Checks staged files, or `--against <ref>` for a branch. --strict exits 1.
set -u

STRICT=0
AGAINST=""
while [ $# -gt 0 ]; do
  case "$1" in
    --strict) STRICT=1 ;;
    --against) shift; AGAINST="${1:-}" ;;
    *) echo "docs-sync-check: unknown option $1"; exit 2 ;;
  esac
  shift
done

git rev-parse --git-dir >/dev/null 2>&1 || { echo "docs-sync-check: not inside a git repository; nothing to check."; exit 0; }

if [ -n "$AGAINST" ]; then
  changed=$(git diff --name-only "$AGAINST"...HEAD)
else
  changed=$(git diff --cached --name-only)
fi

src_changed=$(printf '%s\n' "$changed" | grep -E '^src/' | grep -vE '\.test\.ts$|/__mocks__/|/__fixtures__/')
docs_changed=$(printf '%s\n' "$changed" | grep -E '^docs/|^README\.md$|^AGENTS\.md$|^\.env\.example$')

if [ -n "$src_changed" ] && [ -z "$docs_changed" ]; then
  echo "docs-sync-check: WARNING source changed but no doc did:"
  printf '%s\n' "$src_changed" | sed 's/^/  /'
  echo "docs-sync-check: check docs/architecture/components.md and the routing table in AGENTS.md."
  if [ "$STRICT" -eq 1 ]; then exit 1; fi
  exit 0
fi
echo "docs-sync-check: ok."
exit 0
