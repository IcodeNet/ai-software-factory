# Personas: each agent has a job, and the factory enforces it

A persona is a small file that gives an AI agent one job, a list of tools it may use, and the files it may touch. The factory checks the rules in code. It does not just ask the agent to behave.

## What it is for

The factory uses AI agents for different jobs: plan, code, fix, review, write the pull request text. A reviewer must never edit code. A coder must never touch your secrets. A persona file says what each job may do, and the factory stops any run that goes outside it.

The same page covers two related things: which agent program runs each kind of job (the "agent runner per role"), and which repo files the first coding run gets to read first (the "agent resources").

## How to turn it on

1. Point the factory at the persona files that ship with it: `npm run factory -- config set PERSONAS_DIR=./personas`. The shipped `.env.example` already sets this.
2. Optional: add your own stricter files in another folder: `npm run factory -- config set PERSONAS_PROJECT_DIR=./my-personas`. This needs `PERSONAS_DIR`.
3. Optional: change where the patch of a refused run is saved: `npm run factory -- config set REFUSED_WORK_DIR=./my-folder`. The default is `./data/refused-work`.
4. Optional: send each kind of agent run to a different agent program, for example `npm run factory -- config set AGENT_RUNNER_REVIEW=claude-code`.
5. Optional: give the first coding run some repo files to read first: `npm run factory -- config set AGENT_RESOURCES=AGENTS.md,docs/glossary.md`.
6. Restart the gateway (`npm start`). The log says `personas loaded and enforced`.

Two features switch themselves on only with `PERSONAS_DIR`: reviewer agents (`REVIEWER_ADAPTER=persona-agent`) and the agent scanner. The config check refuses both without it. Run `npm run factory -- doctor` to check the persona folder before you start.

## What happens, step by step

1. **Read the files.** At startup the factory reads every `.md` file in `PERSONAS_DIR` (except `README.md`). A file may be at most 64 KB. A bad file stops startup, and the error names the file and every problem in it.
2. **What a file holds.** The top block (the "front matter") has these keys, and no others:
   - `id`: the name. It must match the file name (`reviewer.md` has `id: reviewer`).
   - `job`: one sentence on what it is for.
   - `tone`: how it should sound.
   - `tier`: `low` or `high`, the model size it needs.
   - `allowedTools`: the tools it may use. The known tools are `read-file`, `write-file`, `search-code`, `read-diff` and `run-verify`. A typo stops startup.
   - `filePolicy`: two lists of path patterns, `allow` and `deny`.
   - `inputs`: what it expects to receive, such as `event`, `diff` or `retrieved`.
   - `outputSchemaRef`: the shape its answer must have. One of `triage-decision`, `work-plan`, `change-summary`, `test-report`, `repair-summary`, `review-verdict`, `release-notes`, `improvement-list`.
   - Below the block comes the prompt: plain text that tells the agent its role.
3. **Eight personas are required.** `triager`, `planner`, `coder`, `tester`, `fixer`, `reviewer`, `code-reviewer` and `release-writer` must all exist. Two more ship with the factory: `improver` (the read-only scanner) and `verifier` (the review panel member that tries to break a change).
4. **File rules.** A path must match an `allow` pattern and no `deny` pattern. A deny always wins. A persona with `write-file` must have at least one `allow` pattern. A persona with an empty `allow` list may not change any file. That is how the reviewers, the improver, the triager and the release writer stay read-only. The coder may change `src/`, `test/`, `tests/`, `docs/` and `*.md` files, but never `.env` files, key files, hidden folders, `infra/` or `package-lock.json`.
5. **Your own files can only narrow.** A file in `PERSONAS_PROJECT_DIR` replaces a shipped persona with the same `id`. It may remove tools, add deny patterns, or shrink the allow list. It may not add tools, drop a deny, widen the allow list, raise the tier from `low` to `high`, change the output shape, or add a new persona id. A file that does stops startup. Even then, a path must pass both the shipped rules and yours.
6. **The prompt goes first.** When a workflow step names a persona, the factory puts the persona's text in front of the task, once, so the agent hears its role and limits before the work.
7. **The tools are passed on.** The persona's tool list goes to the agent program, which maps it onto its own switches when it has any.
8. **The check after the run.** Coding programs edit files themselves, so the factory cannot stop an edit as it happens. It takes a snapshot of the working folder before and after the run (read-only, using git status), and checks every file that changed. If one is outside the persona's rules, the run is refused, even if the run also failed. Files that git ignores, such as a local `.env`, are not seen by this check.
9. **A refusal stops the ticket.** The factory raises an error and does not push the refused edit, because a push to a protected path such as a CI file could run code. It saves the edit as a patch in `REFUSED_WORK_DIR`, a private local folder. The log says `persona policy refused the run; edit saved locally, not pushed`.
10. **The answer is checked.** A persona's answer must fit its `outputSchemaRef`. An answer that does not fit is rejected and never repaired. A reviewer's answer is the verdict described in the Review guide.
11. **Which program runs which job (runner per role).** Each agent run has a role: `implement` (the first edit), `repair` (fixes after failed checks or a rejected review), `review` (the reviewer agents and the scanner) and `plan` (the read-only planner, which also uses the review program, and only when that program is `codex` or `claude-code`, the two that can be held to a read-only tool list). `AGENT_RUNNER` picks the program for all of them (`codex`, `claude-code`, `scion`, `hermes` or `scripted`; default `codex`). `AGENT_RUNNER_IMPLEMENT`, `AGENT_RUNNER_REPAIR` and `AGENT_RUNNER_REVIEW` override it for one role. Blank means use `AGENT_RUNNER`. If no role is set, one program does everything. `AGENT_RUNNER_BIN` names the program file for `AGENT_RUNNER` only; any other program uses its default name. `AGENT_REUSE_SESSION=true` needs `claude-code` for both `implement` and `repair`.
12. **Agent resources.** Before the first coding run, the factory reads each file in `AGENT_RESOURCES` from the working folder, in order, and puts them in front of the ticket under the heading "Repository rules and context, chosen by the factory". Each file is cut at 8,000 characters and the whole pack at 24,000. A missing file is skipped. A path must be a plain path inside the repo: no hidden files or folders, no `..`, and no `.env`, `.pem` or `.key` files. A bad path stops startup. If a persona lists `retrieved` in its `inputs` and `RETRIEVAL_DOCS_DIR` is set, up to four matching doc sections are added to the same pack.

## Where you see the result

- The gateway log: `personas loaded and enforced`, with the count and any project overrides.
- `npm run factory -- doctor`: the `personas` check shows how many loaded and how many your project narrowed, or the exact problem in a bad file. It never prints a persona's prompt.
- A refused run: the log line above, and a `.patch` file in `REFUSED_WORK_DIR`.
- The Setup screen: the "personas" group holds `PERSONAS_DIR`, `PERSONAS_PROJECT_DIR`, the hooks and the refused-work folder. The "agent" group holds the runners and `AGENT_RESOURCES`.
- The Cost screen splits agent runs from model calls for every runner.

## How to turn it off

1. Remove the folder setting: `npm run factory -- config unset PERSONAS_DIR`. Agent runs then pass through with no checks. The config check refuses this while `REVIEWER_ADAPTER=persona-agent` is set, so switch that back first.
2. Use one program again: run `npm run factory -- config unset` for each of `AGENT_RUNNER_IMPLEMENT`, `AGENT_RUNNER_REPAIR` and `AGENT_RUNNER_REVIEW`.
3. Stop sending files: `npm run factory -- config unset AGENT_RESOURCES`.
4. Restart the gateway.

The agent scanner turns on `PERSONAS_DIR` by itself (with the shipped folder) when scans are on and `PERSONAS_DIR` is blank, because the read-only `improver` is what keeps the scanner from editing files.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `PERSONAS_DIR` | not set (`./personas` in `.env.example`) | The folder of persona files. Blank means no enforcement. |
| `PERSONAS_PROJECT_DIR` | not set | Your files, which may only narrow the shipped ones. Needs `PERSONAS_DIR`. |
| `REFUSED_WORK_DIR` | `./data/refused-work` | Where the patch of a refused run is saved. Never pushed. |
| `AGENT_RUNNER` | `codex` | The agent program for every role: `codex`, `claude-code`, `scion`, `hermes`, `scripted`. |
| `AGENT_RUNNER_IMPLEMENT` | blank (uses `AGENT_RUNNER`) | Program for the first edit. |
| `AGENT_RUNNER_REPAIR` | blank (uses `AGENT_RUNNER`) | Program for repairs. |
| `AGENT_RUNNER_REVIEW` | blank (uses `AGENT_RUNNER`) | Program for reviewer agents, the scanner and the read-only planner. |
| `AGENT_RUNNER_BIN` | not set | Path or name of the `AGENT_RUNNER` program. |
| `AGENT_RUNNER_SCRIPT_DIR` | not set | Needed when any role uses `scripted`. |
| `AGENT_RESOURCES` | blank | Repo files put in front of the first coding run. |
| `RETRIEVAL_DOCS_DIR` | not set | Docs searched for personas that list `retrieved` as an input. |

Technical record: [ADR 0012](../decisions/0012-personas-as-enforced-files.md), [ADR 0020](../decisions/0020-persona-enforcement-narrow-only.md), [ADR 0041](../decisions/0041-persona-id-in-agent-request.md), [ADR 0075](../decisions/0075-agent-runner-per-role.md), [ADR 0098](../decisions/0098-persona-prompt-and-empty-change.md), [ADR 0110](../decisions/0110-agent-resources.md).
