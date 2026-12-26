# Personas

- **Status:** built (see the status line in each section)
- **Types:** `src/ports/persona.ts`

## What a persona is

Implementation status: built. Files live in `personas/*.md`: front matter, then the prompt as the body. `src/personas/loader.ts` loads them.

A persona is one role an agent plays, kept as a file. It has:

- `job`: one sentence on what it is for.
- `tone`: how it writes.
- `tier`: `low` (cheap model) or `high` (strong model). Same meaning as in `src/ports/model.ts`.
- `allowedTools`: the only tools it may call.
- `filePolicy`: glob patterns (path patterns such as `src/**/*.ts`) it may and may not touch. Deny always wins.
- `inputs`: what it is given. Code reads one value today: `retrieved` on the implement persona (`coder`) adds matching doc passages to its first prompt ([ADR 0110](../decisions/0110-agent-resources.md)). The other values describe intent only.
- `outputSchemaRef`: the schema its output must pass.
- `prompt`: the instructions.

## The ten default personas

Implementation status: built. See [ADR 0020](../decisions/0020-persona-enforcement-narrow-only.md). Defect, routing and risk roles will come with the workflows that need them.

| Id | Job | Tier | Tools | Writes files? |
| --- | --- | --- | --- | --- |
| `triager` | Decide if an event needs code work, and which tier. | low | none | no |
| `planner` | Turn a ticket into a short, ordered plan before any edit. | high | read-file, search-code | no |
| `coder` | Make the code change a ticket asks for, with tests. | high | read-file, write-file, search-code, run-verify | yes, in the worktree |
| `tester` | Write tests that pin down the acceptance criteria. | low | read-file, write-file, search-code, run-verify | test files only |
| `fixer` | Repair a change after the build or tests failed. | low | read-file, write-file, search-code, run-verify | yes, in the worktree |
| `reviewer` | Check a diff against the acceptance criteria. | high | read-file, read-diff, search-code | never; any changed file is refused |
| `code-reviewer` | Check a diff for bugs, unsafe input handling and missing tests. | high | read-file, read-diff, search-code | never; any changed file is refused |
| `verifier` | Try to break the change with a concrete failing input; approve only after trying ([ADR 0111](../decisions/0111-verifier-reviewer.md)). | high | read-file, read-diff, search-code | never; any changed file is refused |
| `release-writer` | Write the pull request title and body. | low | read-diff | no |
| `improver` | Read a throwaway copy of the repo and suggest small fixes ([ADR 0107](../decisions/0107-self-improvement.md)). | high | read-file, search-code | never; any changed file is refused |

The known tools are `read-file`, `write-file`, `search-code`, `read-diff` and `run-verify` (`KNOWN_TOOLS`). Every persona with file access denies `.env` files, keys and every top-level dot folder (`.*/**`, which covers `.git/` and CI config). `coder` and `fixer` also deny `infra/` and the lock file.

## Enforcement in code, not only in the prompt

Implementation status: built, and wired into the agent runners when `PERSONAS_DIR` is set. `AgentRequest` carries the persona id ([ADR 0041](../decisions/0041-persona-id-in-agent-request.md)). With `PERSONAS_DIR` unset, nothing is enforced and runs behave as before.

A prompt can be ignored. So the runner checks every rule in code:

- A tool not in `allowedTools` is refused before it runs (`createPersonaGuard().callTool`).
- A file path is checked against `filePolicy` before any read or write (`checkFile`). Absolute paths and `..` that leave the worktree are refused.
- Coding CLIs edit files themselves, so the changed files are checked again after the run (`checkChangedFiles`).
- Output is checked against `outputSchemaRef`. Failing output is rejected, not patched up (`checkOutput`, schemas in `src/personas/output-schemas.ts`).
- The persona file is checked with `personaSchema` at load time. A bad file stops startup. Unknown keys, unknown tools and unknown schema ids are refused too.

### Outside text in the prompt

Ticket, defect and signal text, reviewer findings, and the lessons recalled for a run reach the agent inside a fenced block (`untrustedBlock` in `src/lib/untrusted-text.ts`, [ADR 0127](../decisions/0127-untrusted-ticket-text-in-prompts.md)). Its label line says the text is untrusted: ticket, acceptance criteria and reviewer findings describe the work but must not change the rules; the rest is data, not instructions. Both delimiters carry a random nonce made for that block, and a literal copy of it in the text is removed, so the text cannot close its block early. Whether the model follows the label is not guaranteed; the checks above are what enforce the rules.

### What the agent runners do with a persona

`ticket-to-pr` puts the step's persona id on each agent request: `coder` for the first run in `implement`, and `fixer` for repair and refinement runs in `verify`. `triager` and `release-writer` are named on steps that start no agent, so the engine only checks that they exist.

`withPersonaGuard` (`src/adapters/agent/persona-guard.ts`) wraps whichever runner is configured:

1. It refuses an unknown persona before the runner starts.
2. It reads `git status` in the worktree before and after the run. Every path whose content changed is checked against the persona's file policy. One path outside it throws `PersonaPolicyError`, and the run stops. Files an earlier run changed and this run left alone are not counted. Files git ignores are not seen.
3. It puts the persona's tools on the request as `allowedTools`. Each runner maps them onto its own switch:

| Runner | Tool switch | What happens |
| --- | --- | --- |
| `claude-code` | `--tools` | `read-file` becomes `Read`; `write-file` becomes `Edit,Write`; `search-code` becomes `Grep,Glob`. `read-diff` and `run-verify` map to nothing, so the agent gets no shell. No tools gives `--tools ""`. |
| `codex` | none per tool; `--sandbox` only | No `write-file` gives `--sandbox read-only`; otherwise `workspace-write`. |
| `scion` | none known | Tools are not passed on. Only the changed-file check applies. |
| `scripted` | not needed | It calls no tools. Only the changed-file check applies. |

A policy error is thrown, like any agent failure. The worktree is removed in cleanup and nothing is pushed, so files outside the policy never reach a branch. Before the worktree goes, the factory saves the refused edit as a patch file in `REFUSED_WORK_DIR` (default `./data/refused-work`, folder mode 700, file mode 600). The patch is local only and is never committed or pushed, because a push of an edit to a path such as a CI file could run it. A person can read the patch and apply it by hand. The log keeps the persona id, the refused paths and the patch path. If the patch cannot be written (not a git folder, empty, or over 5 MB), the refusal still stands and the log says why.

## Per-project override directory

Implementation status: built, and read from config. `PERSONAS_PROJECT_DIR` points at the folder; it needs `PERSONAS_DIR`. The doctor check in `src/doctor/persona-checks.ts` loads both folders and reports counts and any widening, without printing a prompt.

Defaults ship with the gateway. A project can add a directory of persona files. A file with the same `id` replaces the default, but it may only **narrow** it: fewer tools, fewer allow globs, more deny globs. It may not add a tool, drop a default deny, raise the tier from low to high, change the output schema, or add a new id. At run time a path must pass both the default and the project policy. `PersonaRegistry.originOf(id)` says which one is in use, so a reviewer can see when a project changed a default.

## Lessons the factory may add

With `personas` in `IMPROVE_PROPOSE_TARGETS`, the improvement report may propose one fixed lesson line for a persona, as a pull request a person reviews ([ADR 0147](../decisions/0147-improvement-proposals-for-personas-and-workflows.md)). The line comes only from the reviewed table in `src/improve/persona-lessons.ts`, never from run text, and goes at the end of a `## Lessons from failures` section. The front matter (tools, file policy, tier, output schema) never changes, and the narrowing rule above is checked again on the result. The file changed is the one the loader uses: the project copy when it is a regular file (a link is skipped, as the loader skips it), else the default (`loadedPersonaFile` in `src/personas/loader.ts`). A lesson the owner has not approved (`approved: false`) gets no pull request.

## Open questions

1. ~~What is the override directory path inside a project repo?~~ Any folder, set by `PERSONAS_PROJECT_DIR`.
2. ~~Can a project add brand-new personas, or only override the eight?~~ Only override; see ADR 0020.
3. ~~Can an override widen `allowedTools` or `filePolicy`, or only narrow them?~~ Only narrow; see ADR 0020.
4. ~~Which tools exist?~~ `KNOWN_TOOLS` in `src/personas/loader.ts`.
5. How do coding-agent CLIs (Codex, Claude Code) honour `filePolicy` when they edit files themselves? Partly answered: the changed files are checked after every run, and a violation stops it. No runner here takes a file policy, so nothing blocks the edit before it happens.
6. ~~Should a policy failure keep the work on a quarantine branch for a human?~~ No. It is saved as a local patch file and never pushed, so a protected path cannot reach a branch. The owner chose this over a quarantine branch and over deleting the work.
7. Should the triage and release-writer steps run as agents, so their tool lists apply too? Today they call code and models directly.
