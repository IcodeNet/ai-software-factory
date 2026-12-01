#!/bin/sh
# Points git at .agents/hooks/git. Safe to run twice. Exits 0 when there is no git repository yet.
set -u

if ! git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "hooks:install: no git repository here yet. Run 'git init' first, then 'npm run hooks:install' again."
  exit 0
fi

ROOT=$(git rev-parse --show-toplevel)
chmod +x "$ROOT"/.agents/hooks/*.sh "$ROOT"/.agents/hooks/git/*
git config core.hooksPath .agents/hooks/git
echo "hooks:install: core.hooksPath is now $(git config --get core.hooksPath)."
echo "hooks:install: undo with 'git config --unset core.hooksPath'."
exit 0
