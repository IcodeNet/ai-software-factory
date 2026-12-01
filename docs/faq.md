# Questions people ask

Short answers to what a first-time reader asks. Each answer names the file that proves it. Where a claim was not run, it says **not run**.

## What it does and what it costs

**Can it push a change to my live product without a person saying yes?** No. It never merges or deploys. It pushes a branch (`src/vcs/git-workspace.ts`) and, when `VCS_PROVIDER` is `github` or `azure_devops`, opens a pull request (`src/vcs/pull-request.ts`). A person merges it. No code in `src/` calls a merge.

**Who is to blame if a change it made breaks something?** The factory only proposes changes. The person who confirms a gate (their id is stored in the gate audit log) and the person who merges the pull request put a change live. The repo has no `LICENSE` file and makes no warranty statement yet.

**What does it cost per ticket?** With the default settings, nothing: triage uses keyword rules and no model. If you set `COST_PRICING_PATH` to a price file, the gateway records tokens and cost for each run after it ends ([cost tracking](runbooks/cost-tracking.md)). There is no estimate before a run, and the coding agent's own tokens are not counted.

**How many tickets can it handle in a day?** One ticket at a time per gateway process (`src/gateway/job-queue.ts`). The limits per ticket are 15 minutes per agent run (`AGENT_TIMEOUT_MS`), 10 minutes per verify command (`VERIFY_TIMEOUT_MS`) and up to 3 attempts (`MAX_ATTEMPTS`). A person still reviews and merges every pull request and answers every gate.

**If I stop using it, do I keep what it built and learned?** Yes. Code is on branches in your own repository. Lessons, run events, gate decisions, the job ledger and costs are one SQLite file at `SQLITE_DB_PATH`, which any SQLite tool can read ([backup and restore](runbooks/sqlite-backup-restore.md)).

**Is there a weekly report?** No. You can run `npm run cost:report -- --last N` for recent run costs, `npx tsx scripts/audit-export.ts` for gate decisions, and read `GET /runs` for outcomes when `EVENTS_READ_TOKEN` is set.

## What it works with

**Does it work on Windows without WSL?** Not tested. The code has no platform checks, but every documented command assumes a POSIX shell. Every check in these docs was run on Linux under WSL. Use WSL.

**Does it support GitLab or Bitbucket?** Not for pull requests or webhooks: `VCS_PROVIDER` accepts only `none`, `github` and `azure_devops` (`src/config/env.ts`, and a test rejects `gitlab`). With `VCS_PROVIDER=none` the branch is pushed to any git remote and you open the merge request yourself.

**Which languages and test tools can it work on?** Any language, as long as `VERIFY_COMMANDS` names commands that exit non-zero on failure (default `npm test;npm run build`). The built-in repair classifier only recognises TypeScript, JavaScript and lint messages as simple fixes, so other stacks send repairs to the strong model (`src/adapters/decision/keyword.ts`).

**Does it work in other human languages?** The default `keyword` triage reads English words only. A ticket in Welsh or French matches no keyword, so it is classed as not needing code and skipped. Whether a model-based decision adapter copes is **not run**.

**Can it work on a very large monorepo?** There is no size limit, but the gateway serves one repository, clones it in full with no shallow clone (10-minute clone limit), and runs `VERIFY_COMMANDS` over the whole worktree. The review gate reads only the first and last 3,500 bytes of the diff (`src/gateway/review.ts`), so set `VERIFY_COMMANDS` to the checks that matter.

## How it decides

**When does it use the cheap model and when the strong one?** The default `keyword` adapter sends a ticket to the cheap tier only when it mentions a simple job (typo, readme, docs, comment, rename, lint, bump, copy change, markdown), has no complex word (refactor, race, migration, security, auth, async, performance, multi-file, integration, architecture, state, concurrency) and is under 1,200 characters. Other code tickets go to the strong tier. Tickets with no code word are skipped (`src/adapters/decision/keyword.ts`). To change the rule, set `DECISION_PROVIDER` (`keyword`, `local-model`, `jev`, `microsoft-decision`) or edit the word lists.

**Which steps count as risky, and who decides?** The workflow author, in code. The defect responder's fix step and both risk-capture review steps pause at a human gate. The ticket-to-PR flow never does: failed work goes to a quarantine branch instead. There is no config file for adding or moving gates ([human gates](architecture/human-gates.md)).

## Extending it

**How do I add a new source of work?** Implement `SourcePort` (`src/ports/source.ts`) in a new file under `src/adapters/source/`. Add its id to `SOURCE_ADAPTER_IDS` in `src/config/env.ts` and a branch in `buildSource` in `src/adapters/source/index.ts`. Add a fixture and a test. Routing and workflows do not change. See [ADR 0023](decisions/0023-source-adapters-from-published-docs.md).

**How do I add my own agent?** An agent runner is a function `(request: AgentRequest) => Promise<AgentRunResult>` (`src/ports/agent-runner.ts`). It edits files in `request.workspacePath` and returns `ok`, `failed` (with `retryable`), `timed_out` or `policy_refused`. Register its id in `AGENT_RUNNERS` (`src/config/env.ts`) and in `buildAgentRunner` (`src/adapters/registry.ts`). The `add-agent-runner` skill in `.agents/skills/` lists the steps.

**Is there a stable plugin interface?** No. Every adapter id is a closed list checked at startup, and adapters are compiled into the repo. An extension is a fork or a pull request. The package is version 0.2.0 and private, so no compatibility promise is made.

## Memory of past lessons

**How do I read, edit or remove a lesson?** There is no command or route. Lessons are rows in the `episodes` table of the SQLite file. Read them with any SQLite tool. Remove one with `delete from episodes where id = '<id>'`. These three steps were run on a temporary database.

**How do I release a quarantined lesson?** Edit the row's `status` back to `active`. It then comes back in recall (run on a temporary database). Recall scans each lesson again, so a lesson whose text still matches a pattern in `src/safety/lesson-patterns.ts` is quarantined again. Change its text first.

## Security and data

**What stops a malicious ticket from leaking secrets or running harmful commands?** Ticket text is **not** scanned for prompt injection, and it goes into the agent prompt. The defences are containment: the agent process sees no gateway secrets (only its tier's model key), every command runs without a shell, the persona guard refuses tools and paths outside its policy and saves refused edits as a local patch that is never pushed, and nothing is merged without a person.

**What data leaves my network?** With the default settings, nothing. If you pick a hosted provider, it receives: the ticket title, description and acceptance criteria (triage); the verify error snippet (repair); a head-and-tail excerpt of the diff (review); the error-and-fix text (lesson writing). The coding agent sends whatever files it reads from the worktree to its tier's model endpoint.

**What permissions does it need on my code host?** With `VCS_PROVIDER=none` no token is needed. The default is `github`, where `VCS_TOKEN` (or a `gh` login) is used to push branches and to open pull requests (`gh pr create` or `az repos pr create`), on the one repository. Admin is never needed by the code. The exact token scopes to grant (for example contents and pull requests on GitHub) are **not run**; start with the least and add what fails.

**Do quarantined failures keep sensitive data, and for how long?** There are three kinds of quarantine. Quarantined ledger jobs keep only a redacted copy of the event and are purged after `JOB_LEDGER_RETENTION_DAYS` (default 30). `quarantine/<ticket>` branches, quarantined lessons and refused-work patches are not purged automatically. They can hold the agent's unredacted code changes, so delete them by hand when triage is done ([quarantined branches](runbooks/quarantined-branch-triage.md)).

**Has it had an independent security review?** No. The controls are covered only by this project's own tests and CI.

**Can it meet GDPR, including deleting a person's data on request?** There is no per-person deletion. Data is removed only by age. The gate and risk audit tables are append-only by design, so approver ids in them cannot be erased without editing the SQLite file by hand. The project makes no compliance claim.

## Running it

**How long does setup take, and how do I check it worked?** A few minutes, mostly `npm ci`. It worked when `npm run doctor` prints `ok` on every line and `curl localhost:3000/healthz` returns `{"status":"ok"}` ([local setup](runbooks/local-setup.md)).

**How do I remove it completely?** Delete the clone (it holds `node_modules`, `dist`, `data/` and `.env`), delete the `factory-*` folders the samples leave in `$TMPDIR`, and run `docker compose down -v` if you used Docker.

**How much CPU, memory and disk does it need?** The Azure template gives the gateway 1 vCPU and 2 GiB of memory (`infra/main.bicep`). Disk is the SQLite file plus the repo clone plus one worktree per running ticket. No per-run figure has been measured.

**Where are the logs?** The gateway writes JSON lines to standard output (`src/logging/logger.ts`), with secrets and auth headers redacted. Locally, read them with `docker compose logs gateway`. On Azure, the Container Apps environment ships them to the Log Analytics workspace the template creates. Any other log tool can read the same stream.

**How do I upgrade without losing runs in progress?** An upgrade is a restart. On SIGTERM the gateway gives the running ticket `SHUTDOWN_TIMEOUT_MS` (25 seconds by default) and then exits. Set `JOB_LEDGER_ENABLED=true` first, so a job that was cut off is queued again once at the next start ([job ledger](runbooks/job-ledger.md)). Or raise `SHUTDOWN_TIMEOUT_MS` and the platform's stop grace period to cover a full agent run. A restart of a real agent run was **not run**.

## Words

**Is there one glossary, and is it kept in step with the code?** Yes: [glossary.md](glossary.md). A test (`src/docs/docs-truth.test.ts`, run by `npm test`) fails when a store creates a table or sets a PRAGMA the glossary does not name, when a relative doc link breaks, or when a doc names a source file under `src/` that does not exist. Other wording is checked by review only.
