# Components

Each module has one job. Outside calls (HTTP, child processes) are passed in as functions, so tests can replace them.

## `src/gateway`

- **`index.ts`**: the entry point. It loads and checks config, wires the real dependencies, and clones `REPO_URL` if needed. It starts HTTP and handles SIGTERM/SIGINT: readiness goes to 503, then the running ticket gets up to `SHUTDOWN_TIMEOUT_MS`, then the DB closes.
- **`app.ts`**: the Express app. Routes: `GET /healthz` (process alive), `GET /readyz` (DB open, repo ready, not shutting down), `POST /webhooks/jira-or-ado`. It logs requests through pino-http with method, URL and status only.
- **`webhook.ts`**: checks the signature (HMAC-SHA256 or shared token, constant-time compare). It parses Jira and Azure DevOps payloads with zod, and turns Atlassian Document Format into plain text.
- **`job-queue.ts`**: an in-memory serial queue with duplicate checks per ticket. With `JOB_LEDGER_ENABLED`, it writes each job to SQLite before the 202 reply and re-queues unfinished jobs at startup ([ADR 0050](../decisions/0050-durable-job-ledger.md)).
- **`pipeline.ts`**: steps 2–10 for one ticket. It builds the prompt, chooses branch names, and decides quarantine or PR.
- **`engine.ts`**: the verify → heal → review loop. It returns success or failure. It never pushes anything.
- **`triage.ts`**: step 2. It asks the configured decision adapter (`src/adapters/decision`), or falls back to keyword rules.
- **`review.ts`**: step 7 failure classification and step 8 review gate, each with a deterministic fallback.
- **`agent-review.ts`**: the optional review gate that runs reviewer personas as read-only agents and returns findings ([ADR 0072](../decisions/0072-reviewer-findings-and-panel.md)).
- **`verify.ts`**: runs `VERIFY_COMMANDS` (and `PREPARE_COMMANDS` before the first agent run) in the worktree with a clean environment and keeps the last 2,500 characters of output.
- **`edges.ts`**: wires the optional parts: sources, router, gates, retrieval, owners, risk scans, and the job-ledger enqueue. The scan route itself is `scan-router.ts`.
- **`aeep-pr-repair.ts`**: the offline decision core of the AEEP detect-and-repair job. It turns a ledger view and the open pull requests on `aeep/` heads into a plan to close, flag or leave each one. Its ledger, listing, sink and scheduler are interfaces with fakes only; it is not mounted. See [aeep-pr-repair-job.md](aeep-pr-repair-job.md).
- **`personas-hooks.ts`**: loads personas and hooks when `PERSONAS_DIR` and `HOOKS_ENABLED` are set.

## `src/adapters`

- **`agent/runners.ts`**: builds the command line for each agent runner (codex, claude-code, scion, hermes, scripted). The agent sees only `PATH`, `HOME` and its own tier's model settings. With `AGENT_RUNNER_IMPLEMENT`, `_REPAIR` or `_REVIEW` set, `registry.ts` builds one runner per distinct id and routes each request by its `role` ([ADR 0075](../decisions/0075-agent-runner-per-role.md)).
- **`agent/stream-command.ts`**: runs the agent command, stops it after the idle timeout, and keeps the head and tail of long output.
- **`agent/persona-guard.ts`**: checks the files an agent changed against its persona's rules.
- **`decision/`**: the decision adapters (`keyword.ts`, `local-model.ts`, `jev.ts`, `microsoft-decision.ts`) and their circuit breaker.
- **`model/`**: the model adapters (`openai-compatible.ts`, `anthropic.ts`, `fake.ts`) and their circuit breaker.

## `src/memory`

- **`sqlite-store.ts`**: the episodes table, the FTS5 index, BM25 recall, and query sanitising. See [data-model.md](data-model.md).
- **`reflector.ts`**: step 9. It asks Hermes for a JSON lesson and checks it with zod. If Hermes fails, it builds a lesson from the first error line and the changed files.

## `src/metrics`

- **`summary.ts`**: `summariseMetrics`, pure figures over the job ledger, the run events and the run costs (delivered share, quarantined, held at a gate, tries and the share that needed a repair, cycle time and per-step median and 90th percentile, cost per run and per delivered change, the five costliest runs, autonomy and interventions by kind). Each null figure carries a reason; steering notes are counted from the job ledger's `steering_notes` table, written by the steer route. Served read-only as `GET /metrics/summary?days=N` from `src/events/http.ts` behind `EVENTS_READ_TOKEN` ([ADR 0128](../decisions/0128-metrics-summary.md), [ADR 0134](../decisions/0134-autonomy-interventions-and-step-times.md)), and shown on the Dashboard's Last 30 days panel (`ui/src/metrics-panel.tsx`).

## `src/improve`

- **`evidence.ts`** reads failed and held jobs from the job ledger and lessons that keep missing (ADR 0117) from the gateway's SQLite file, opened read-only. **`propose.ts`** groups them by fault code with no model, keeps causes on 3 or more tickets, and turns the few with a safe rule into changes to `factory.json`, checked against the definition schema. **`open-pr.ts`** writes only the definition file on a `factory-improve/<hash>` branch and opens one pull request, or reports the one already open for it (`createOpenPullRequestFinder` in `src/vcs/pull-request.ts`); there is no merge call and no force push. Run by `npm run factory -- improve propose [--open-pr]` (`src/cli/commands/improve.ts`, [ADR 0135](../decisions/0135-improvement-proposals-against-the-definition.md)).

## `src/inbox`

- **`inbox.ts`**: `buildInbox`, a pure list of everything waiting on a person, oldest first: pending gates, and quarantined runs and runs held for change risk that are still the newest ledger row for their ticket (`latestHeld` in `src/ledger/job-ledger.ts`), each with its ticket, a plain title, what is asked and how to act. **`http.ts`** serves it read-only as `GET /inbox` behind `EVENTS_READ_TOKEN` ([ADR 0132](../decisions/0132-waiting-on-you-inbox.md)).

## `src/change-risk`

- **`measure.ts`**: a pure function that reads the final diff and the verify history and returns a blast radius, a verification complexity and a low, medium or high tier ([ADR 0073](../decisions/0073-change-risk-measure.md)). `ticket-to-pr.ts` calls it at `dispatch` when `CHANGE_RISK_MODE` is not `off`.

## `ui/static`

- **`tokens.css`**: the colours and sizes for both themes, navy and blue ([ADR 0105](../decisions/0105-navy-ui-look.md)). **`app.css`** builds the rounded cards from them. **`logo-mark.png`** and **`favicon.png`** are the real logo artwork.

## `src/cost`

- **`recorder.ts`**: adds up each run's model calls and coding-agent runs; `agentAmount` is the agents' part ([ADR 0104](../decisions/0104-agent-run-cost.md)).
- **`meter.ts`**: `meterModel` and `meterAgent` wrap the model tiers and the agent runner so every call is counted.
- **Reviewed-change check** (`src/workflows/ticket-to-pr.ts`, `src/vcs/git-workspace.ts`): dispatch pushes only the diff the review approved, and `push` reads the remote back ([ADR 0108](../decisions/0108-push-what-was-reviewed.md)).
- **`limit.ts`**: the spending limit. `limitAgent` refuses an agent run once `COST_LIMIT` is reached ([ADR 0106](../decisions/0106-spending-limit.md)).

## `src/vcs`

- **`git-workspace.ts`**: clone, `worktree add -B`, staged diff against `origin/<base>` (with fixed output options, so repository config cannot change the diff the checks read; ADR 0137), commit, push with `--force-with-lease`, remove. Auth goes through `GIT_CONFIG_*` env vars, so tokens never appear in process arguments. The commit identity comes from `COMMIT_AUTHOR_NAME` and `COMMIT_AUTHOR_EMAIL` ([ADR 0102](../decisions/0102-commit-author-identity.md)).
- **`pull-request.ts`**: `gh pr create` or `az repos pr create`; `createOpenPullRequestFinder` finds an open pull request from a branch (`gh pr list --head` or `az repos pr list --source-branch`), used by `improve propose --open-pr` ([ADR 0135](../decisions/0135-improvement-proposals-against-the-definition.md)).

## `src/lib`, `src/config`, `src/logging`

- **`run-command.ts`**: `execFile` with an argument list and a timeout. It never uses a shell. For `git` it drops the variables a git hook exports to pick a repository (`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE` and similar; git's own list of repository-local variables plus `GIT_NAMESPACE` and `GIT_QUARANTINE_PATH`, with the config ones kept), so a run started from a hook works on the folder it is given. Only a command run as `git` itself is cleaned. A command other than `git` that is given no `env` inherits the process environment.
- **`diff-paths.ts`**: `parseDiffPaths` reads every path a `git diff` touches, both sides of a rename, copy or delete, with git's quoting undone; any section it cannot read makes the result a failure. Used by the `protected-paths` hook, the hook runner, the change-risk measure and the lesson file list in `src/memory/reflector.ts` ([ADR 0137](../decisions/0137-protected-paths-read-every-diff-path.md)).
- **`http.ts`**: `fetch` with a timeout and a bearer token.
- **`secret-compare.ts`**: `secretsMatch`, the one constant-time secret check every route and source uses ([ADR 0103](../decisions/0103-review-cleanups.md)).
- **`minimal-env.ts`**: the PATH-and-HOME-only environment that agents and verify commands start with.
- **`sqlite-table.ts`**: `tableExists`, for stores that may open a file before its table is created.
- **`env.ts`**: the zod config schema and startup checks.
- **`load-env.ts`** with `src/cli/env-file.ts`: the one settings file, `.env` (or `--file` / `FACTORY_ENV_FILE`), with the shell on top. A left-over `factory.env` is not read; the gateway warns and `config check` gives the Fix ([ADR 0122](../decisions/0122-one-settings-file.md)).
- **`logger.ts`**: pino with redaction of auth, cookie, signature and token headers.

## `src/cli`, `src/ui`, `ui`

- **`gateway/attempt-request.ts`**: reads a `Max attempts: N` line from a ticket and returns the lower of N and the cap ([ADR 0078](../decisions/0078-ticket-may-ask-for-fewer-attempts.md)).
- **`src/chaos/`**: a fake model server that misbehaves on purpose, and the chaos tests ([ADR 0080](../decisions/0080-chaos-testing.md)). `src/lib/http.ts` and `src/lib/explain-error.ts` turn failures into one plain sentence.
- **`src/standins/`**: the local model server, git sandbox and ticket sender used to test without a paid service. `npm run standins` starts them (ADR 0082, `architecture/standins.md`).
- **`src/fault/`**: `classifyStop` turns a stop cause and reason into a fault code, retry rule and next step ([ADR 0077](../decisions/0077-fault-codes.md)).
- **`src/workflows/agent-resources.ts`**: reads the `AGENT_RESOURCES` files from the worktree (path checks, symlink check, size caps) and, when the `coder` persona lists `retrieved`, adds up to four doc passages from the `RETRIEVAL_DOCS_DIR` index; it builds the repository-context section of the first agent prompt ([ADR 0110](../decisions/0110-agent-resources.md)).
- **`src/review-eval/`**: the review catch-rate check (ADR 0109). `score.ts` reads a case file and scores one review verdict: a planted defect counts as caught only when the review rejects and a finding on the planted file names the mechanism. `scripts/review-catch-rate.ts` runs the configured review gate on each case in `examples/review-eval/`.
- **`src/scan/`**: scheduled gap scans (ADR 0084). `command-scanner.ts` runs a tool the team chose and reads one JSON finding per line, `stryker-scanner.ts` reads Stryker's JSON mutation report, `report.ts` turns findings into ticket drafts (dedupe, per-run cap, severity floor, dry run), `schedule.ts` parses `SCAN_SCHEDULE` and keeps the `scan_runs` table, `runner.ts` runs what is due, and `wire.ts` starts the timer inside the gateway, skipping a tick while a ticket is queued or running. `agent-scanner.ts` asks the coding agent, as the read-only `improver` persona, to read a throwaway worktree and suggest fixes; `queue-ticket.ts` sends them into the factory's own queue when `SELF_IMPROVE_MODE=auto` (ADR 0107). `factory scan run` runs it by hand. Off unless `SCAN_ENABLED=true`.
- **`src/cli/`**: the `factory` command. Each command in `commands/` returns a result object and prints nothing; `format.ts` makes the text. See [ADR 0070](../decisions/0070-setup-cli.md). `maskUrlCredentials` in `settings.ts` shows the user name and password of a web address as `***` in `config show`, `config set` and the console's settings; it reads the address as a browser does (`new URL()`, the user part ends at the last `@`), and for a value that is not a valid web address it keeps only what follows the last `@` when the text before it holds a `:` or `/`. When the whole value reads as one address with a user part (as `new URL()` reads it), that user part is masked first, where it is written. A value that holds several addresses (split by commas, semicolons, spaces, tabs or line breaks, or one packed into another's path) has each one masked, and so does a password that holds blank space. The query and fragment of each address with a scheme (with or without a host, but not a file path) show as `?***` and `#***` when `new URL()` reads them as not empty (the path is kept). Before the query is checked, the split pieces are joined back into whole addresses: the pieces after an address belong to it up to the next piece that is an address with a host, and that piece too belongs to it when the query so far is only a bare `?` or `#`, as `new URL()` reads it. The joined text is read once, so a separator or blank space before the `?` or `#` (`https://host/api;jsessionid=abc?token=…`, `https://host/ ?token=…`) or right after it (`https://host/?;token=…`) does not let the query show; the pieces after the `?` or `#` are shown as `***`. A separator at the very end of the value is left out, so `https://host/?;` stays as written. The masking can hide more than the user part (`a:b?c` shows as `a:b?***`), which is safe. `commands/config-set.ts` checks a value against the value as shown (the settings file line and the value in use, which may come from the shell or the factory definition): the same shown value writes nothing, and while a shown value holds `***`, any other value that still holds `***` is refused, with a Fix line that says where the value in use is set. `upsertLine` and `removeLine` in `env-file.ts` find a key's lines with the same pattern that dotenv (the library that reads the settings file) uses, so they match `KEY=value` and `KEY: value`, skip lines inside another key's quoted value, and change all the lines of a value that runs over several lines; `upsertLine` changes the last one, the one dotenv keeps. A change ends at the end of the line where the value ends, so the comment lines and blank lines after the setting stay; a test checks that the copied pattern still matches the installed dotenv. `commands/resume.ts` continues a quarantined ticket through `scripts/resume-ticket.ts` ([ADR 0076](../decisions/0076-resume-from-quarantine-branch.md)).
- **`src/bench/`**: golden-ticket replay (`golden.ts`, used by `scripts/replay-golden.ts`) and `factory bench` (`bench.ts`, `src/cli/commands/bench.ts`), which runs the golden tickets offline under the defaults and each definition or overlay ([ADR 0136](../decisions/0136-benchmarks.md)).
- **`src/definition/`**: `factory.json`, the versioned factory definition (ADR 0126). `schema.ts` is the strict schema, `to-settings.ts` maps it onto existing settings, `load.ts` reads the file. `factory definition validate|schema` (`src/cli/commands/definition.ts`) checks it; `apply.ts` layers it under the shell and `.env` at startup when `FACTORY_DEFINITION` is set, for the gateway and the CLI alike. See [factory-definition.md](factory-definition.md).
- **`src/mcp/factory-mcp.ts`**: the read-only MCP server behind `factory mcp` (`src/cli/commands/mcp.ts`). It runs on stdin and stdout when a chat app starts it, and its four tools read `/inbox`, `/metrics/summary` and `/jobs` with `EVENTS_READ_TOKEN`, or check a local `factory.json`. No write tools. `src/mcp/safe-text.ts` makes three kinds of output safe, each in its own way. Tool errors that show the gateway's own error text mask the read token, the credential after `Bearer`, `Basic` or `Token`, and the token shapes that `redactText` (`src/events/redact.ts`) knows; other setting values are not masked there. Its gateway requests go to addresses built by `gatewayRequestUrl` (`src/lib/gateway-url.ts`), as `factory ui`'s do, so a path prefix is kept and a query token in GATEWAY_URL is never sent. The start-up refusal, the "did not answer" error and the `curl` Fix line for an answer that is not JSON show the gateway address with its user name, password, query and fragment removed (or leave it out when it is not a valid URL); a second address packed into its path has its user part shown as `***`, by the same `maskLeftovers` step that `maskUrlCredentials` uses. `factory ui` uses the same rule for its `gateway:` start-up line and for the address in the sidebar. The stderr line for library errors masks the read token at any length and every other setting value of four characters or more. See [ADR 0133](../decisions/0133-read-only-factory-mcp-server.md); the check against the MCP specification is [mcp-spec-audit.md](mcp-spec-audit.md).
- **`src/ui/server.ts`**: the local web server behind `factory ui`. It binds `127.0.0.1` only, checks Host, a per-run token and (for writes) Origin, and proxies the run monitor to the gateway. Every request to the gateway goes to an address built by `gatewayRequestUrl` (`src/lib/gateway-url.ts`, shared with the factory MCP server): a copy of GATEWAY_URL with its user name, password, query and fragment cleared and the route joined onto its path, so a path prefix such as `/factory` is kept. The user name and password are dropped, not sent: the read routes accept only `Authorization: Bearer` with the read token, and the ticket form is checked by its signature header instead. A GATEWAY_URL that is not a valid address does not fail the Services list: it names no port, so no gateway is shown as `external`. See [ADR 0071](../decisions/0071-local-setup-ui.md).
- **`ui/src/`**: the browser pages (React). `setup.tsx` edits non-secret settings, `doctor.tsx` shows the checks, `services-panel.tsx` runs the gateway through `src/ui/services.ts` (ADR 0093), `docs-page.tsx` reads `docs/` through `src/ui/docs.ts` (ADR 0092), `fix-popup.tsx` shows every Fix as an (i) popup with Copy (`fix-help.ts` parses the line, ADR 0090), `monitor.tsx` draws the live workflow graph (with a replay slider, `replay.ts`, ADR 0086) with xyflow. `npm run build:ui` bundles them into `dist/ui`. `wizard.tsx` is the seven-step guided Setup, `dashboard.tsx` lists the job queue by state (ADR 0083, read only), folds finished jobs and has a Delivered filter (ADR 0123), and shows each job's step trail, try count and fault (ADR 0124, `src/events/run-trail.ts`), with the review scorecard and panel tiles from `ticket-trail.tsx` (ADR 0125), `overlay.tsx` holds the Ctrl K palette and `?` help, and `theme.ts`, `icons.tsx` and `shell.tsx` make up the look (ADR 0081). `npm run ui:check` drives all of it in a real browser.

## Outside the code

- **`.scion/templates/default-coder.yaml`**: the agent template. It passes model keys only, never VCS tokens.
- **`Dockerfile.gateway`**, **`docker-compose.yml`**: containers. See the root README.
- **`infra/main.bicep`**: Azure. See [../runbooks/deploy-to-azure.md](../runbooks/deploy-to-azure.md).
- **Session reuse** (ADR 0087): `session` on the agent request (`src/ports/agent-runner.ts`), set by the workflow on the first edit and resumed by repairs in `src/gateway/engine.ts`; `claude-code` turns it into `--session-id` / `--resume`.
- **Stop a live run** (ADR 0088): `src/workflows/run-registry.ts` knows the live runs, `src/workflows/engine.ts` checks it before each attempt and abandons the running attempt on `force`, `src/gateway/stop-router.ts` is the authenticated route.
- **Pull request feedback** (ADR 0089): `src/vcs/pull-request-status.ts` reads checks and reviews with `gh`, `src/cli/commands/pr.ts` is `factory pr status|fix`, and `feedback` / `existingPullRequest` on `runTicketToPr` carry the answer.
- **Default repository** (ADR 0091): `FACTORY_CHECKOUT_PATH` in `src/config/env.ts` is the default `REPO_PATH`, so the factory works on its own checkout unless told otherwise.
