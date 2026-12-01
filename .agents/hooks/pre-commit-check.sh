#!/bin/sh
# Runs the type check and the unit tests. Exit 0 = both pass, 1 = blocked.
set -u

ROOT=$(git rev-parse --show-toplevel 2>/dev/null) || ROOT=$(pwd)
cd "$ROOT" || exit 1

# Git exports these to hooks; the git-workspace tests would then use this repo's index instead of their temp repo.
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE GIT_PREFIX GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES

if [ ! -d node_modules ]; then
  echo "pre-commit-check: BLOCKED node_modules is missing. Run 'npm ci' first."
  exit 1
fi

echo "pre-commit-check: npx tsc --noEmit"
if ! npx tsc --noEmit; then
  echo "pre-commit-check: BLOCKED the type check failed. Fix the errors above."
  exit 1
fi

echo "pre-commit-check: npx vitest run"
if ! npx vitest run --reporter=dot; then
  echo "pre-commit-check: BLOCKED a unit test failed. Fix it, or run 'npx vitest run <file>' to focus."
  exit 1
fi

echo "pre-commit-check: type check and unit tests passed."
exit 0
