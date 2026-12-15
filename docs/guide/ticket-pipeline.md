# The ticket pipeline: what happens to one ticket

Follow one ticket from the moment it is picked up to the moment it becomes a pull request or is held for a person.

## What it is for

A ticket is a work request: an id, a title, a description and acceptance criteria (the list of things that must be true when the work is done). The pipeline turns it into a finished change without anyone sitting at the keyboard. It works in a private copy of your repo, runs your checks, repairs failures a few times, and then either delivers or stops and keeps the work for a person. It never deletes work.

## How to turn it on

It is always on. Nothing to set to start it: every ticket the gateway accepts goes through it.

The settings below only change how it behaves. The ones most people touch are `VERIFY_COMMANDS` (your checks), `MAX_ATTEMPTS` and `PREPARE_COMMANDS`.

## What happens, step by step

1. **Triage.** The factory decides whether the ticket asks for a change to files in the repo. It also picks a size for the agent: `low` (small jobs such as typos and docs) or `high` (core logic, several files). A ticket that is a question, a meeting or manual testing gets `skip` and ends here as "ignored". If the triage tool is unavailable, the ticket is skipped and flagged for a human. The default triage tool is rule-based (`DECISION_PROVIDER`).
2. **Recall.** The factory looks up lessons it learned from earlier runs on this repo (up to two) and adds them to the agent's instructions.
3. **Make a private workspace.** The factory fetches `BASE_BRANCH` and makes a git worktree (a second working folder on its own branch, so your main folder stays untouched). The folder is `.scion/agents/<ticket id>` inside `REPO_PATH`, and the branch is `ai-factory/<ticket id>`. The id is lower-cased; an id with odd characters gets them replaced and a short hash added. A branch left over from an earlier run is reset.
4. **Prepare step.** If `PREPARE_COMMANDS` is set, those commands run once in the new folder, for example to install dependencies. If one fails, the ticket is held right away with the code **PREPARE_FAILED**. No agent runs and no attempt is used. Blank means no prepare step.
5. **Baseline check.** With `BASELINE_CHECK` on (the default), the factory runs your checks once on the untouched copy. If they already fail, the ticket is held with the code **BASELINE_RED** and no agent runs, because the agent could not tell its own mistakes from old ones. Set `BASELINE_CHECK=false` to skip this. This check is also skipped when you resume a held ticket (see below).
6. **Agent run.** The coding agent edits the files in the private folder. It is told the ticket, the requirements, and to change only what the ticket needs. `AGENT_RESOURCES` can add repo files such as `AGENTS.md` to its instructions. A single agent run is stopped after `AGENT_TIMEOUT_MS`.
7. **Verify commands.** The factory runs `VERIFY_COMMANDS`, in order, with no shell. The default is `npm run --if-present lint;npm test;npm run build`. It stops at the first one that fails. Each command has `VERIFY_TIMEOUT_MS`. The commands get a minimal environment with none of the gateway's secrets.
8. **Repair attempts.** Each pass of "verify, then review" is one attempt. `MAX_ATTEMPTS` sets how many are allowed. The default is 3, and 3 is the hard maximum.
   - If the checks fail, the factory sorts the failure by how hard it looks. A failure it judges to be outside the change (for example a missing tool) ends the ticket at once as held. Otherwise an agent run repairs it, and the next attempt starts from the repaired files. The repair gets the failure output and any matching lessons.
   - If the checks pass, the change is reviewed against the acceptance criteria. If the review says no, one agent run revises the change and the next attempt starts. If the checks pass and the agent changed nothing, the ticket ends as "no changes were needed".
   - The last attempt launches no repair. If it still fails, the ticket is held.
   - A ticket may ask for fewer attempts, never more. Put a line of its own in the description or criteria, such as `Max attempts: 1`. A request above the setting is ignored.
   - With `HEAL_STOP_ON_NO_PROGRESS=true`, the factory stops early when two failures in a row look the same (it compares the output after removing times and ids). It holds the ticket with the code **NO_PROGRESS** instead of spending the other attempts. The default is off.
9. **Idle timeout.** `AGENT_IDLE_TIMEOUT_MS` abandons the agent step if the agent prints nothing, and no call finishes, for that many milliseconds. It then holds the ticket with the code **STEP_IDLE**. The default is `0`, which is off. This is different from `AGENT_TIMEOUT_MS`, which caps one agent run by total time.
10. **Deliver.** When a change passes review, the pipeline commits it, runs the delivery check, pushes the branch and opens a pull request. That part has its own page: [pull-requests.md](pull-requests.md).
11. **Clean up.** The private folder is always removed at the end, whatever the result.

### When the ticket is held (quarantine)

A ticket is held, called "quarantined" in the screens, when it cannot finish on its own. Causes include: the attempts ran out, the baseline or prepare step failed, the agent went idle, a hook (a rule that can refuse a change) said no, change risk was high with `CHANGE_RISK_MODE=hold`, or a person stopped the run.

1. The factory commits whatever is in the private folder with a message starting `wip(<ticket id>):`.
2. It pushes that work to a branch named `quarantine/<ticket id>`. The work is kept for a person.
3. It records a fault code with one sentence on what to do next. For example **VERIFY_FAILING**, **REVIEW_REJECTED**, **BASELINE_RED**, **STEP_IDLE**, **NO_PROGRESS**.

If the failure happened before the private folder existed, nothing is pushed, because there is no work to keep.

### Resume a held ticket

1. Fix the problem on the `quarantine/<ticket id>` branch, or fix the setting that caused the hold.
2. Save the ticket as a JSON file with `id`, `title`, `description` and `acceptanceCriteria`.
3. Run `npm run factory -- resume --ticket ./ticket.json`. Add `--from BRANCH` to use a branch other than `quarantine/<ticket id>`.
4. The factory builds a new private folder from that branch. It makes no triage call and no first agent run. Prepare, verify, review and delivery all run again, with a fresh count of attempts.
5. The command exits `0` when a pull request or branch comes out, and `1` with the fault code and its Fix line if the ticket is held again.
6. With the job ledger on (`JOB_LEDGER_ENABLED`, on by default), the result is recorded as a new job row, so the Dashboard and its "Waiting on you" panel show it: a delivered resume clears the held item, and a resume held again replaces it with the new hold. The row is keyed by the ticket id. A ticket id with characters a job key cannot hold (only letters, digits and `._:/-` are allowed, with no leading dash) is resumed but not recorded, and the command prints a note saying so; pass `--job <job key>` to record it. If the job came in as a source event, its key is the event id (for example `jira:PROJ-1` from the tracker source); add `--job <job key>`, as the "Waiting on you" item's command already does. A resume that could not start records nothing.

A resume does not tell the agent which line was wrong. If you resend a changed ticket, say plainly in the text which file and line to change.

## Where you see the result

- The Monitor screen lists each job with its state: queued, running, done, failed or quarantined. A finished job shows one result line, such as `pull request <link>`, `branch <name> pushed (no pull request provider)`, `no changes were needed`, or `held (<fault code>): <reason>; kept on <branch>`.
- A running job shows when the agent last printed anything, which is the first sign of a stuck agent.
- The gateway log has one line per stage. Examples: `triage complete`, `verification attempt`, `verification failed`, `ticket quarantined for human review`, `pull request opened`.
- A held ticket's work is on the `quarantine/<ticket id>` branch in your remote.

## How to turn it off

You cannot turn the pipeline off, but each safety step has its own switch:

1. Baseline check: `npm run factory -- config set BASELINE_CHECK=false`.
2. Prepare step: clear `PREPARE_COMMANDS`.
3. Idle timeout: set `AGENT_IDLE_TIMEOUT_MS=0`.
4. No-progress stop: set `HEAL_STOP_ON_NO_PROGRESS=false`.
5. Fewer repairs: lower `MAX_ATTEMPTS` (1 to 3).

Restart the gateway after changing a setting.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `VERIFY_COMMANDS` | `npm run --if-present lint;npm test;npm run build` | The checks, separated by `;` and run without a shell. |
| `VERIFY_TIMEOUT_MS` | `600000` (10 minutes) | Time limit for each check command. |
| `MAX_ATTEMPTS` | `3` | Verify attempts before the ticket is held. 1 to 3. |
| `BASE_BRANCH` | `main` | The branch the private copy starts from. |
| `REPO_PATH` | the factory's own folder | The repo the factory works on. |
| `PREPARE_COMMANDS` | empty | Commands run once in the new folder before the agent starts. |
| `PREPARE_TIMEOUT_MS` | `900000` (15 minutes) | Time limit for each prepare command. |
| `BASELINE_CHECK` | `true` | Run the checks on the untouched copy first. |
| `AGENT_TIMEOUT_MS` | `900000` (15 minutes) | Time limit for one agent run. |
| `AGENT_IDLE_TIMEOUT_MS` | `0` (off) | Hold the ticket after this long with no agent output. |
| `HEAL_STOP_ON_NO_PROGRESS` | `false` | Stop repairing when two failures in a row look the same. |
| `AGENT_RESOURCES` | empty | Repo files put in front of the first agent run. |
| `CHANGE_RISK_MODE` | `off` | `off`, `note` or `hold`. `hold` keeps a high-risk change for a person. |

Technical record: [ADR 0001](../decisions/0001-typed-triage-before-llm.md), [ADR 0003](../decisions/0003-git-worktree-isolation-via-scion.md), [ADR 0019](../decisions/0019-workflow-engine.md), [ADR 0056](../decisions/0056-agent-idle-timeout.md), [ADR 0058](../decisions/0058-heal-no-progress-stop.md), [ADR 0074](../decisions/0074-workspace-prepare-step.md), [ADR 0076](../decisions/0076-resume-from-quarantine-branch.md), [ADR 0077](../decisions/0077-fault-codes.md), [ADR 0078](../decisions/0078-ticket-may-ask-for-fewer-attempts.md), [ADR 0094](../decisions/0094-baseline-check.md), [ADR 0095](../decisions/0095-job-result.md).
