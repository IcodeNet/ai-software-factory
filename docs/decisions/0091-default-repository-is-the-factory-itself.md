# 0091. The default working repository is the factory itself

- **Status:** accepted
- **Date:** 2026-10-25

## Context

`REPO_PATH` defaulted to `./data/target-repo`, a folder that does not exist on a fresh checkout. The first Doctor run failed, and the factory had nothing to work on until a person pointed it at a clone. The owner wants the factory to be able to use a model to improve itself out of the box.

## Decision

- `REPO_PATH` defaults to the folder the code runs from (`FACTORY_CHECKOUT_PATH`, two levels above `src/config` or `dist/config`). A blank value, as copied from `.env.example`, means the same.
- Any other path is used as given. A deployment that works on another repository sets `REPO_PATH` (and `REPO_URL` if it should be cloned). The container image still sets `REPO_PATH=/repos/target`, so containers are unchanged.
- The default adds no vendor address. The folder's own `origin` remote decides where a branch is pushed.
- The agent never edits the checkout itself. Each ticket gets a git worktree under `.scion/agents/<ticket>` (already git-ignored), made from `origin/<BASE_BRANCH>`, and the branch is pushed. `fetch` and `worktree add` do not change the files a person has open in the main checkout.
- The Setup wizard marks the Repository step optional and says the default is the factory's own code.

## Consequences

- On a fresh checkout the Doctor's repository check passes, so a first run has fewer steps.
- Work starts from `origin/<BASE_BRANCH>`, not from uncommitted changes in the checkout. Those changes are not seen by the agent.
- Branches the factory pushes land on the checkout's own remote. With `VCS_PROVIDER=none` that is a branch only. A pull request needs `VCS_PROVIDER` and a token.
- Not covered: stopping the factory from changing its own gate or its own protected files. Use `HOOKS_ENABLED=protected-paths` with `HOOK_PROTECTED_PATHS` (for example `.agents/**`, `AGENTS.md`) before letting it work on itself unattended.
