<p align="center">
  <img src="docs/images/logo.png" alt="IcodeNet AI Software Factory" width="560">
</p>

# AI Software Factory

Ticket in, verified change out.

## Vision

Tickets and defects often wait days for someone to pick them up. Much of that work is routine, and a coding model could do it. But a model that runs unchecked is costly and hard to trust. This project builds a safe, cheap and checkable AI loop: it turns tickets and alerts into verified pull requests or reviewed actions, while people stay in charge.

## How it helps a company

New to the idea? Read [the software factory in six parts](docs/software-factory/README.md): what a factory is, how this one is built, what it offers, how to install and monitor it, and what it gives each role.

Most teams have a pile of small, routine tickets: a typo in the docs, a missing null check, a config tweak. Each one waits for a person who has something more important to do. The factory picks those up, makes the change on a private copy of your code, runs your own tests, and hands a person a branch or a pull request to review.

![A ticket goes in, is checked, edited, verified and reviewed, and comes out as a branch or pull request](docs/images/flow.png)

**What a team gets**

- **Routine work leaves the queue.** A ticket arrives by webhook from **Jira**, **Azure DevOps** or **GitHub Issues**, by `curl`, from a form in the UI, or as a file dropped in a folder. Bug reports from **Sentry** and alerts from **incident.io** also arrive by webhook; by default the factory logs them, and routing rules can send them to a workflow. Each webhook is checked with the signature or token that vendor documents. The coding agent does the edit. People review instead of typing.
- **Nothing reaches your code unchecked.** Your tests and build must pass, and a review gate must approve the diff. If your repository is already red, no agent starts and the reason says which check failed.
- **A person always decides.** The factory never merges. Work it cannot finish is kept on a `quarantine/<ticket>` branch with the reason, and nothing is deleted.
- **It runs on your terms.** Plain rules or a cheap model handle the routine steps. It talks to a model host you choose (a local Ollama, a LiteLLM proxy, an OpenAI-compatible host or Anthropic), and secrets are masked before anything is stored or shown.

![Five safeguards: signed intake, baseline check, your tests and build, review gate, and a person decides](docs/images/safety.png)

**See what was delivered**

The Dashboard counts tickets by state and gives each one a line that says what it produced: the pull request, the pushed branch, or why it was held.

![The Dashboard: state counts and one result line per ticket](docs/images/tracking.png)

The numbers above are example data. To try it with your own tickets, see [Send a ticket](docs/tickets.md).

**The real thing:** the diagram above is an illustration; this is an actual screenshot of the local console
(the Dashboard screen, `npm run ui`), talking to a live gateway. The one finished ticket is a test ticket sent by the
browser check (`npm run ui:check`), so the numbers are example data too.

![A real screenshot of the local console's Dashboard screen, connected to a running gateway](docs/images/ui-dashboard.png)

## Goal

- **Event-driven.** Work starts when an event arrives (a webhook, a drop file or a scan request), not on a timer.
- **Spends few tokens.** Plain rules or a cheap model handle routine steps. The strong model runs only when a step needs it.
- **Vendor-neutral and free by default.** Every outside service sits behind a port (a small interface) with swappable adapters (one implementation per vendor or tool). The defaults are free and run on your own machine.
- **Every action is checked.** Your tests and build must pass, and a review gate must approve the diff.
- **Failures are quarantined, not deleted.** Failed work goes to a `quarantine/<ticket>` branch, or stays in the run record, for a human to read.
- **Humans approve risky steps.** A human gate (a saved pause point) stops a workflow until a named person confirms.
- **Full audit trail.** Run events, gate decisions and job states are stored in SQLite, with secrets masked first.

## Architecture

```mermaid
flowchart LR
  S["Sources<br/>ticket webhook, POST /sources/:id, drop folder"] --> I["Intake<br/>signature, template, delivery id, rate limit"]
  I --> Q["Job queue + job ledger"]
  Q --> R["Router<br/>routing rules + fingerprint dedupe"]
  R --> W["Workflow engine<br/>ticket-to-pr, defect-responder, risk-capture"]
  W --> A["Agent runner<br/>fenced by its persona"]
  A --> V{"Verify, heal, review"}
  V -- pass --> P["Branch, or branch + pull request"]
  V -- 3 failures, unfixable, or hook blocks --> X["Quarantine branch<br/>kept for a human"]
  W -. pauses at .-> G["Human gate<br/>named person confirms"]
  G -. resume .-> W
  W -. run events .-> E["Run event log<br/>GET /events live view"]
  M[("Lessons<br/>episodes table")] -- recall top 2 --> W
  V -- healed run --> D["Distil a lesson"] --> M
```

What each box is in the code:

- **Sources and intake** (`src/adapters/source/`, `src/gateway/app.ts`, `src/gateway/webhook.ts`, `src/ledger/`): check the signature, the ticket template, the delivery id and the rate limit, then reply `202`.
- **Job queue and job ledger** (`src/gateway/job-queue.ts`, `src/ledger/job-ledger.ts`): one job at a time. Queued jobs survive a restart; set `JOB_LEDGER_ENABLED=false` to turn that off.
- **Router** (`src/router/`, `src/dedupe/`): picks a workflow by rule and drops repeats of the same problem. The ticket webhook skips the router and goes straight to `ticket-to-pr`.
- **Workflow engine** (`src/workflows/engine.ts`): runs the steps in order, with at most 3 attempts per step.
- **Agent runner** (`src/adapters/agent/`, `src/personas/`): the coding agent works in its own git worktree. When `PERSONAS_DIR` is set, the persona guard (a role file enforced in code) limits its tools and the files it may change.
- **Verify, heal, review** (`src/gateway/engine.ts`, `src/gateway/verify.ts`, `src/gateway/review.ts`): run your checks, repair failures, then score the diff.
- **Human gates** (`src/gate/`): used today by `defect-responder` and `risk-capture`.
- **Change risk** (`src/change-risk/`): an optional measure of blast radius and verification complexity on each finished change, shown in the PR body ([ADR 0073](docs/decisions/0073-change-risk-measure.md)).
- **Run events** (`src/events/`): progress records, readable as a live stream when `EVENTS_READ_TOKEN` is set.
- **Lessons** (`src/memory/`): a healed run becomes a one-line lesson. Later tickets recall the best matches.

The ticket path, step by step:

1. **Ingestion.** `POST /webhooks/jira-or-ado` checks the signature and the payload shape. It replies `202` at once and queues the ticket.
2. **Semantic firewall.** The decision port answers two questions: "does this need code?" and "which tier?". The default `keyword` adapter answers with rules, offline. Any other adapter falls back to `keyword` if it fails.
3. **Episodic recall.** The ticket text is searched against past lessons with SQLite FTS5 (full-text search). The 2 best BM25 matches (a standard relevance score) go into the prompt.
4. **Workspace isolation.** The gateway creates a git worktree under the repo on branch `ai-factory/<ticket>`.
5. **Code synthesis.** The agent runner (`AGENT_RUNNER`) runs in that worktree with only its tier's endpoint, model and key.
6. **Verification.** `VERIFY_COMMANDS` (default `npm run --if-present lint;npm test;npm run build`) run in the worktree. They run with no gateway secrets in their environment.
7. **Healing.** A failure is classified as `low_fix`, `high_fix` or `unfixable`. The matching tier gets a repair prompt. At most 3 attempts in total.
8. **Review gate.** The decision port scores the diff against the acceptance criteria. It approves only when match > 0.85 and flaw risk < 0.15. The `keyword` adapter only blocks empty diffs and obvious secrets, so its PRs say a human must review them in full.
9. **Distillation.** If the run healed, the low-tier model turns the error and the fix into a one-line rule. That rule goes into SQLite. If the model is unavailable, a rule-based summary is stored instead.
10. **Dispatch.** The gateway commits and pushes. With `VCS_PROVIDER=none` it stops there. With `github` (the default) or `azure_devops` it also opens a PR through `gh` or `az`.

More detail is in [docs/architecture/overview.md](docs/architecture/overview.md). The original box diagram is in [soul.md](soul.md).

## Quick start (local, free)

Installing in your own company? Read [Install the factory in your own company](docs/install-for-another-company.md) first. It marks what is verified and what is not.

You need Node 22 (see `.nvmrc`), git, and a C++ toolchain only if no prebuilt SQLite binary fits your platform.

```sh
nvm use                      # or put Node 22 first on PATH
npm ci
npm run sample:ticket        # one ticket through the whole pipeline, offline, no keys
npm run factory -- doctor    # setup CLI: checks tools; `npm run factory -- help` lists config commands (docs/agent-setup.md)
npm run ui   # optional local page: setup, doctor, live run monitor (ADR 0071)
npm run --silent factory -- mcp   # optional, started by a chat app: read-only tools over MCP (docs/guide/factory-mcp.md)
cp .env.example .env         # then set WEBHOOK_SECRET (openssl rand -hex 32)
npm run build
npm run doctor               # checks git, the agent runner, the VCS CLI you chose, and SQLite FTS5
npm start
curl localhost:3000/healthz  # {"status":"ok"}
```

`npm run sample:ticket` builds a throwaway git repo in a temp folder, then runs one ticket with the `keyword` decision adapter, the `fake` model and the `scripted` runner. The first scripted attempt fails the check on purpose, so you see verify, heal, review, a stored lesson, and a pushed branch.

For real coding runs, start a local model server ([docs/runbooks/local-models.md](docs/runbooks/local-models.md)) and install the agent runner (the default `codex` runner: `npm install -g @openai/codex`).

Send a signed test webhook:

```sh
BODY='{"issue":{"key":"DEMO-1","fields":{"summary":"Fix typo in README"}}}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')
curl -X POST localhost:3000/webhooks/jira-or-ado \
  -H 'Content-Type: application/json' -H "X-Hub-Signature: sha256=$SIG" -d "$BODY"
# {"status":"queued","ticketId":"DEMO-1"}
```

## Adapters

Vendor names appear only as adapter ids. Pick one with the matching variable. Paid and hosted adapters are optional; nothing paid is on by default.

"Verified against" says what the adapter was checked with: `live` (a real call or run), `docs` (the vendor's published API or `--help` output only), or `nothing`.

| Port | Adapter id | Cost model | Verified against | Notes |
| --- | --- | --- | --- | --- |
| decision | `keyword` (default) | free | live | Rules, offline. Always the last link of a chain. |
| decision | `local-model` | free | nothing | Asks the low-tier model for strict JSON. |
| decision | `jev` | paid | docs | Hosted typed classifier. |
| decision | `microsoft-decision` | paid | docs | Hosted typed classifier. |
| model | `ollama` (default) | open-source | live | The `openai-compatible` adapter with no key. Default URL `http://localhost:11434/v1`. |
| model | `openai-compatible` | unknown | docs | Any `/chat/completions` endpoint. Needs a URL and key. Cost depends on the host. |
| model | `litellm` | open-source | nothing | Self-hosted proxy. Default URL `http://localhost:4000/v1`. |
| model | `anthropic` | paid | docs | Hosted Messages API. |
| model | `fake` | free | live | Offline stand-in for tests and the sample. |
| agent runner | `codex` (default) | open-source | docs | `codex exec --oss` as a child process. Flags checked against `--help`. An edit run on a live model is unverified. |
| agent runner | `claude-code` | paid | docs | Headless CLI. Flags checked against `--help`. |
| agent runner | `scion` | open-source | docs | Starts every agent in its own container through a hub. Not installed in the image. See ADR 0018. |
| agent runner | `scripted` | free | live | Copies prepared files into the worktree. Tests and the sample only. |
| vcs | `none` (default) | free | live | Commit and push a branch, no PR. |
| vcs | `github` | free tier / paid | nothing | `gh pr create`. |
| vcs | `azure_devops` | free tier / paid | nothing | `az repos pr create`. |

## Configuration

Every variable is read once at startup and checked by a zod schema (a typed validator). A bad or missing value stops the process with a clear message, such as `WEBHOOK_SECRET: is required`. Values are never printed. For optional keys, blank and `none` both mean "not set".

| Variable | Required | Default | What it does |
| --- | --- | --- | --- |
| `WEBHOOK_SECRET` | yes | — | HMAC key for `X-Hub-Signature`, or the shared value for `X-Factory-Token`. At least 16 characters. |
| `PORT` | no | `3000` | HTTP port. |
| `NODE_ENV` | no | `development` | `development`, `test` or `production`. |
| `LOG_LEVEL` | no | `info` | pino level: `fatal` … `trace`, or `silent`. |
| `REQUEST_BODY_LIMIT` | no | `256kb` | Largest webhook body. Bigger bodies get `413`. |
| `EVENTS_READ_TOKEN` | no | not set | Turns on the read-only `GET /events`, `/runs`, `/runs/:id`, `/jobs`, `/scans`, `/metrics/summary`, `/inbox`, `/cost/summary` and `/pr-templates` routes. At least 16 characters and different from `WEBHOOK_SECRET`. Sent as a Bearer header. The gateway, `factory ui` and `factory mcp` must hold the same value. |
| `EVENTS_RETENTION_DAYS` | no | `30` | How long run events are kept. Older ones are purged at startup and every `JOB_LEDGER_PURGE_HOURS` (ADR 0021). |
| `MCP_TOOL_CALLS_PER_MINUTE` | no | `60` | Tool calls the read-only `factory mcp` server answers, all its tools together: a burst of up to this many, then this many a minute on average (a token bucket held in the server process; it starts full). Blank means 60. Over the limit a tool returns an error that names the limit and says how many seconds to wait, and the gateway is not called. A whole number of at least 1. See the [factory MCP guide](docs/guide/factory-mcp.md). |
| `OTEL_EXPORT_ENABLED` | no | `false` | Off sends nothing. Only the lower-case word `true` turns it on, and only when `OTEL_EXPORTER_OTLP_ENDPOINT` is also set; blank and `false` are off, and any other value (`TRUE`, `1`, `yes`, `on`) stops the gateway at startup. See [tracing export](docs/guide/tracing.md) (ADR 0141). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | no | not set | Base address of an OpenTelemetry collector that accepts OTLP over HTTP, for example `http://localhost:4318`; `v1/traces` is added. `http` or `https`, with no user name, password, query or fragment in it. A redirect is never followed. |
| `OTEL_EXPORTER_OTLP_HEADERS` | no | not set | Extra headers for the collector as `name=value` pairs separated by commas, for example an access key. A secret: never logged or printed. Plain `http://` to a host that is not local or on a private network logs one start-up warning (see the tracing guide). |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | no | `10000` | Milliseconds one export request may take (100 to 60000). A slower request is abandoned and its spans are dropped. |
| `TICKET_TEMPLATE_DIR` | no | not set | Folder of ticket templates. When set, incoming tickets that miss required fields get a `400` and are not queued. See [ticket templates](docs/runbooks/ticket-templates.md). |
| `SOURCE_ADAPTERS` | no | `generic-json` | Comma list of inbound sources: `generic-json`, `file`, `github-issues`, `sentry`, `incident-io`, `slack`, `teams`, `jira`, `azure-devops-boards`. Each one listens on `POST /sources/<id>`; `slack` and `teams` start a ticket from a chat message that mentions the app or webhook ([guide](docs/guide/chat-intake.md)). |
| `SOURCE_SECRETS` | no | not set | Per-source signing secrets, each at least 16 characters. A source without one uses `WEBHOOK_SECRET`. |
| `SOURCE_DROP_DIR` | no | `./data/inbox` | Folder the `file` source reads. |
| `SOURCE_PROJECTS` | no | `default` | Folder names the `file` source may read. |
| `ROUTING_RULES_PATH` | no | not set | JSON rules that pick a workflow per event. Unset means tickets run `ticket-to-pr` and everything else is only logged. |
| `DEDUPE_WINDOW_MINUTES` | no | `30` | A repeat of the same event fingerprint inside this window is dropped. |
| `TICKET_ADAPTER` | no | `file` | `file`, `stdout`, `github-issues`, `jira` or `azure-devops-boards`. The hosted ones need `TICKET_TOKEN`; `jira` and `azure-devops-boards` also need `TICKET_URL` and can only comment so far (dry-run previews still work). |
| `TICKET_DIR` | no | `./data/tickets` | Where the `file` ticket adapter writes. |
| `TICKET_TOKEN` | no | not set | Token for the `github-issues`, `jira` or `azure-devops-boards` ticket adapter. |
| `TICKET_URL` | no | not set | The tracker's https address for `jira` (the site) or `azure-devops-boards` (the organisation; if unset, `VCS_ORG_URL` is used and must be https). Write-back only comments on tickets whose address is under it. |
| `TICKET_USER` | no | not set | Account name sent with `TICKET_TOKEN` as basic auth (a Jira Cloud site: the account email). Unset sends the token as a bearer token. |
| `TICKET_WRITE_BACK` | no | `off` | `on` posts each ticket's result (pull request link, pushed branch, held, or no change needed) as one comment on the ticket it came from, through `TICKET_ADAPTER`. Posts when the ticket came from the tracker `TICKET_ADAPTER` names: `github-issues`, `jira` or `azure-devops-boards` tickets at their `/sources` route, and `jira` or `azure-devops-boards` tickets at `/webhooks/jira-or-ado` (`stdout` prints it instead); see [write-back](docs/guide/write-back.md). |
| `CHAT_REPLY_TOKEN` | no | not set | Secret. Bot token (Slack `chat:write` scope) that posts a `slack` ticket's result as one reply in the thread it came from, with the same words as the tracker comment. Used only when `TICKET_WRITE_BACK=on` and `slack` is in `SOURCE_ADAPTERS`; see [chat intake](docs/guide/chat-intake.md). |
| `CHAT_ALLOWED_WORKSPACES` | with `slack` | not set | Comma list of Slack workspace (team) ids, such as `T0ACME001`, whose messages may start work. Required when `slack` is in `SOURCE_ADAPTERS`, as are a `slack` entry in `SOURCE_SECRETS` (no fallback to `WEBHOOK_SECRET`), `DELIVERY_ID_TTL_MINUTES` above 0 and `JOB_LEDGER_ENABLED=true`. A message from another workspace is ignored and logged. |
| `CHAT_ALLOWED_TENANTS` | with `teams` | not set | Comma list of Microsoft Teams tenant (organisation) ids, such as `a1b2c3d4-0000-4000-8000-000000000001`, whose channel messages may start work. Required when `teams` is in `SOURCE_ADAPTERS`, as are a `teams` entry in `SOURCE_SECRETS` (the outgoing webhook's security token; no fallback to `WEBHOOK_SECRET`), `DELIVERY_ID_TTL_MINUTES` above 0 and `JOB_LEDGER_ENABLED=true`. Results show only on the monitor pages, which need `EVENTS_READ_TOKEN`. A message from another tenant is answered "not allowed", logged, and never queued. |
| `NOTIFY_ADAPTER` | no | `file` | `file` or `stdout`. |
| `NOTIFY_DIR` | no | `./data/notices` | Where the `file` notice adapter writes. |
| `NOTIFY_QUIET` | no | `false` | Send a defect notice only when the diagnosis confidence reaches `DEFECT_FIX_CONFIDENCE`. The ticket comment is always written. |
| `DEFECT_HYPOTHESES` | no | `1` | How many diagnoses the defect responder asks for at once (1 to 5). Each is checked for citations; the most confident accepted one wins. Each costs one model call, and the spending limit still applies. |
| `GATE_APPROVE_TOKEN` | no | not set | Turns on the `/gates` review routes and the `/control/runs/:id/stop`, `/control/runs/:id/steer` and `/control/queue/pause|resume` routes (ADR 0088, ADR 0115, ADR 0119). At least 16 characters and different from `WEBHOOK_SECRET` and `EVENTS_READ_TOKEN`. See [human gates](docs/runbooks/human-gates.md). |
| `GATE_EXPIRY_HOURS` | no | `72` | How long a gate waits for a decision before it expires. |
| `RETRIEVAL_DOCS_DIR` | no | not set | Folder of docs the defect responder may cite. Blank means past lessons only. |
| `OWNER_RESOLVERS` | no | `codeowners,git-blame` | Order in which owners are looked up: `codeowners`, `git-blame`, `static`. |
| `OWNER_STATIC_MAP` | no | not set | Path to a JSON map used by the `static` resolver. |
| `DEFECT_FIX_CONFIDENCE` | no | `0.8` | A fix is tried only at or above this confidence, and only after a person confirms the gate. |
| `RISK_TAXONOMY_PATH` | no | not set | JSON risk taxonomy. Unset keeps the risk-capture workflow off. |
| `RISK_TICKET_TEMPLATE` | when risk is on | not set | Ticket template file the risk drafts follow. |
| `RISK_TICKET_PROJECT` | no | `RISK` | Tracker project key for new risk tickets. |
| `RISK_TICKET_TYPE` | no | `Risk` | Tracker work-item type for new risk tickets. |
| `RISK_PROJECTS` | no | empty | Projects a risk scan may read. Empty allows none. |
| `RISK_RETENTION_DAYS` | no | `30` | Stored risk signals older than this are purged at startup and every `JOB_LEDGER_PURGE_HOURS` (ADR 0040). |
| `RISK_MIN_SCORE` | no | `1` | Scored risks below likelihood x impact are not drafted. Unclear scores always are. |
| `PERSONAS_DIR` | no | not set (`./personas` in `.env.example`) | Persona files agent runs are held to. Unset means not enforced. In a container, mount the folder or leave blank. |
| `PERSONAS_PROJECT_DIR` | no | not set | Project overrides that may only narrow the defaults. Needs `PERSONAS_DIR`. |
| `HOOKS_ENABLED` | no | empty | Built-in hook ids, comma-separated. Only `protected-paths` exists. |
| `HOOK_PROTECTED_PATHS` | when that hook is on | empty | Paths that block a pull request: `dir/**` or a plain path. |
| `PR_TEMPLATES_DIR` | no | not set | A directory of PR body templates, one `.md` file per template. Unset means the built-in body. |
| `PR_TEMPLATE` | when `PR_TEMPLATES_DIR` is set | not set | Name (without `.md`) of the active template. Pick it from the Setup page. |
| `REFUSED_WORK_DIR` | no | `./data/refused-work` | Where the patch of a run a persona refused is saved. Local only; never pushed. |
| `SHUTDOWN_TIMEOUT_MS` | no | `25000` | How long SIGTERM waits for the running ticket. |
| `FACTORY_DEFINITION` | no | unset | Path to a `factory.json` (ADR 0126). A relative path is resolved from the package folder for `npm start`, `npm run dev` and `npm run ui` (`npm` moves there), but from the folder you typed `npm run factory -- …` in (`INIT_CWD`); an absolute path avoids the difference. The console makes it absolute for the gateway it starts. Its values are the lowest layer: the shell and `.env` win, and a blank `.env` line counts as unset. `HOOKS_ENABLED` is the union of both. An invalid file stops startup, naming its absolute path; other settings errors show once it is fixed. |
| `DECISION_PROVIDER` | no | `keyword` | Decision adapter id (see Adapters). |
| `DECISION_CHAIN` | no | unset | Comma-separated adapter ids tried in order. `keyword` is always added last. |
| `DECISION_URL` | no | adapter default | Decision endpoint. |
| `DECISION_API_KEY` | no | unset | Decision key. Unset means a hosted adapter fails over to `keyword`. |
| `DECISION_MODEL` | no | adapter default | Decision model or deployment name. |
| `DECISION_AUTH` | no | `bearer` | `bearer` or `api-key` header. |
| `DECISION_PRESET` | no | `foundry` | Endpoint shape for adapters that support more than one host. |
| `DECISION_TIMEOUT_MS` | no | `10000` | Decision request timeout. |
| `DECISION_NEEDS_CODE_THRESHOLD` | no | `0.65` | Probability above which a ticket needs code. |
| `DECISION_REVIEW_THRESHOLD` | no | `0.85` | Criteria match needed to approve. |
| `DECISION_FLAW_THRESHOLD` | no | `0.15` | Flaw risk at or above which the review rejects. |
| `REVIEWER_ADAPTER` | no | `decision-score` | `persona-agent` runs the review panel as read-only agents that return findings the repair run reads. Needs `PERSONAS_DIR`. |
| `PREPARE_COMMANDS` | no | empty | Commands run once in the new worktree before the agent starts, separated by `;` (for example `npm ci`). They run without gateway secrets. A failure quarantines the ticket and uses no repair attempts. |
| `PREPARE_TIMEOUT_MS` | no | `900000` | Time limit for each prepare command. |
| `BASELINE_CHECK` | no | `true` | Run `VERIFY_COMMANDS` once on the untouched branch before the agent starts. If they fail, the ticket is held with fault `BASELINE_RED` and no agent runs (ADR 0094). Costs one extra check run per ticket. A resume skips it. |
| `DELIVERY_CHECK_COMMANDS` | no | empty | Commands run once after the commit and before the push, separated by `;` (ADR 0085). A failure quarantines the ticket with the output and pushes nothing. They run without gateway secrets. |
| `DELIVERY_CHECK_TIMEOUT_MS` | no | `300000` | Time limit for each delivery check command. |
| `REVIEW_MAX_REASKS` | no | `0` | With `persona-agent`: how many times a reviewer whose answer is malformed or rejects with no findings is asked again (0 to 2). Each ask is another agent run. |
| `CHANGE_RISK_MODE` | no | `off` | `note` adds the measured change risk (low, medium, high) to the PR body and run event. `hold` also keeps a high-risk change on a branch for a person instead of opening the PR. Uses `HOOK_PROTECTED_PATHS` for protected paths. |
| `SCORERS_ENABLED` | no | empty | Run-level scorers that grade each finished run ([ADR 0138](docs/decisions/0138-run-level-scorers.md)), comma-separated: `verify-first-try` (verify passed on attempt 1), `review-rejections` (review sent the change back as few times as possible), `attempts-used` (attempts left to spare), `change-size` (low change risk; needs `CHANGE_RISK_MODE`). Grades go on the run's last event and their pass rates on `GET /metrics/summary`, the Dashboard and `factory bench`. Empty is off. |
| `SCORERS_SAMPLE_RATE` | no | `1` | Share of finished runs the scorers grade, 0 to 1. |
| `SCORERS_THRESHOLD` | no | `0.5` | A run passes a check when it scores at or above this, 0 to 1. |
| `REVIEW_PANEL` | no | empty | With `persona-agent`: reviewer personas, comma-separated (`reviewer`, `code-reviewer`, `verifier`). All must approve. `verifier` tries to break the change; give it a different agent runner (`AGENT_RUNNER_REVIEW`) for a second opinion from another model. Blank means `reviewer`. |
| `DECISION_MIN_CONFIDENCE` | no | `0.5` | Below this, triage flags the ticket for a human. |
| `MODEL_LOW_PROVIDER` / `MODEL_HIGH_PROVIDER` | no | `ollama` | Model adapter id per tier. |
| `MODEL_LOW_URL` / `MODEL_HIGH_URL` | no | adapter default | Endpoint. compose sets `http://ollama:11434/v1`. |
| `MODEL_LOW_API_KEY` / `MODEL_HIGH_API_KEY` | no | unset | Key for hosted endpoints. |
| `MODEL_LOW_MODEL` | no | `qwen2.5-coder:1.5b-instruct` | Low-tier model tag. |
| `MODEL_HIGH_MODEL` | no | `qwen2.5-coder:7b-instruct` | High-tier model tag. |
| `MODEL_LOW_TIMEOUT_MS` / `MODEL_HIGH_TIMEOUT_MS` | no | `120000` | Model request timeout. |
| `MODEL_CHAIN_LOW` / `MODEL_CHAIN_HIGH` | no | unset | Comma-separated model adapter ids tried in order. |
| `AGENT_RUNNER` | no | `codex` | Agent runner adapter id. |
| `AGENT_RUNNER_BIN` | no | runner default | Path or name of the binary of `AGENT_RUNNER`. A role runner below uses its own default binary. |
| `AGENT_REUSE_SESSION` | no | `false` | `true` makes repair runs continue the agent session of the first edit, so the agent keeps what it already read (ADR 0087). Needs `claude-code` for both the first edit and the repairs. |
| `AGENT_RESOURCES` | no | empty (none) | Repo files the factory puts in front of the first agent run, such as `AGENTS.md,docs/glossary.md`. The factory chooses them, not the model. Each is read from the ticket's worktree, named in the prompt and capped at 8,000 characters (24,000 in all). Missing files are skipped; hidden, secret-shaped and outside paths are refused. With `RETRIEVAL_DOCS_DIR` set, up to four matching doc sections are added too, because the `coder` persona lists `retrieved`. |
| `AGENT_RUNNER_IMPLEMENT`, `AGENT_RUNNER_REPAIR`, `AGENT_RUNNER_REVIEW` | no | `AGENT_RUNNER` | Send the first edit, the repair runs, or the reviewer agents to a different runner, so a reviewer does not share the writer's blind spots. |
| `AGENT_RUNNER_SCRIPT_DIR` | for `scripted` | unset | Folder of numbered attempt folders. |
| `AGENT_HUB_URL` | no | unset | Hub endpoint for runners that use one. |
| `AGENT_TIMEOUT_MS` | no | `900000` | Time limit for one agent run. |
| `AGENT_IDLE_TIMEOUT_MS` | no | `0` (off) | Quarantine the implement or verify step after this many ms with no agent output. |
| `HEAL_STOP_ON_NO_PROGRESS` | no | `false` | `true` stops repair when two verify failures in a row look the same. |
| `JOB_LEDGER_ENABLED` | no | `true` | Save each job before the 202 reply and queue unfinished jobs again at startup. Set `false` to turn it off. |
| `JOB_LEDGER_RETENTION_DAYS` | no | `30` | Delete finished ledger rows, and steering note records, older than this. A steering note is kept while its job's row is kept. |
| `JOB_LEDGER_PURGE_HOURS` | no | `6` | Hours between those purges while the gateway runs (up to `168`, a week); `0` purges at startup only (ADR 0050). The same timer also purges run events older than `EVENTS_RETENTION_DAYS`, expired delivery ids and risk signals older than `RISK_RETENTION_DAYS`. |
| `SCAN_ENABLED` | no | `false` | Turn on scheduled gap scans (ADR 0084). |
| `SCAN_ADAPTERS` | no | `agent` when scans are on | Scanner ids: `command` (your own tool), `stryker` (mutation tests) and `agent` (the coding agent reads a throwaway copy of the repo and suggests small fixes, held read-only by the `improver` persona; uses the shipped `personas/` when `PERSONAS_DIR` is unset). A broken scan setup turns scans off at start with a warning; it never stops the gateway (ADR 0121). |
| `SCAN_COMMAND` | with `command` | unset | Program and arguments to run in the repository; it prints one JSON finding per line. With only `stryker` listed, it replaces `npx stryker run`. |
| `SCAN_COMMAND_DIMENSION` | no | `testing` | What that command looks for: `testing`, `security`, `design` or `other`. |
| `SCAN_SCHEDULE` | no | unset | How often, like `testing=weekly,security=daily`. Intervals: `hourly`, `daily`, `weekly`, `monthly`. A scheduled scan is skipped while a ticket is queued or running. |
| `SCAN_DRY_RUN` | no | `true` | Show the tickets it would make and send none. |
| `SCAN_MAX_TICKETS_PER_RUN` | no | `3` | Cap on tickets from one scan; the rest wait. |
| `SCAN_MIN_SEVERITY` | no | `low` | Findings below this are listed, not ticketed. |
| `SCAN_TIMEOUT_MS` | no | `1800000` | Stop a scan that runs longer. |
| `SCAN_TICKET_PROJECT` | when not a dry run | unset | Tracker project for scan tickets. |
| `SCAN_TICKET_TYPE` | no | `Task` | Work-item type for scan tickets. |
| `SELF_IMPROVE_MODE` | no | `draft` | What happens to scan suggestions. `draft`: they become tickets in your tracker, and you send each one on. `auto`: each goes into the factory's own queue and becomes a pull request (never merged by the factory). Switch it on the Pipeline screen. `SCAN_DRY_RUN=true` still sends nothing in either mode. |
| `IMPROVE_PROPOSE_HOURS` | no | `0` (off) | Run the improvement report (`improve propose`) inside the gateway every this many hours (up to `168`). A proposed change sends one notice through `NOTIFY_ADAPTER` on the channel `factory-improve` (ADR 0135). |
| `IMPROVE_PROPOSE_OPEN_PR` | no | `false` | With the timer on, open the proposal as a pull request, as `--open-pr` does (never merged). Needs `VCS_PROVIDER` set to a code host. A run is skipped while a ticket or scan is queued or running. |
| `IMPROVE_CLASSIFY_MAX_RUNS` | no | `0` (off) | The most failed runs with no known cause (fault code `UNCLASSIFIED`) one improvement report sends to the low-tier model to sort into a known cause (up to `50`). The low tier is the `MODEL_LOW_PROVIDER` model, or the `MODEL_CHAIN_LOW` list when set; each run is one model call, and with a list that call may try each model in turn when one is unavailable, so the run's error text can reach several of them. Its labels are shown as suggestions and never change `factory.json` unless `IMPROVE_CLASSIFY_OPEN_PR` is on (ADR 0135, Amendment 3: part 2b). |
| `IMPROVE_CLASSIFY_OPEN_PR` | no | `false` | Let the model's labels count towards a proposed change, so `--open-pr` or the timer may open a pull request for it (never merged). Only for a cause with a rule (today `AGENT_TIMED_OUT`, the agent ran out of time) and on 3 or more different tickets; every other label stays a suggestion. Runs the model sorted are marked "labelled by the model, not by the fixed rules". Needs `IMPROVE_CLASSIFY_MAX_RUNS` above `0` (ADR 0135, Amendment 4). |
| `IMPROVE_PROPOSE_TARGETS` | no | empty (off) | Extra things the improvement report may propose changes to, comma-separated: `personas` (one fixed, reviewed lesson line in an agent's written instructions) and `workflows` (a field in the `workflows` section of `factory.json`). An unknown value stops the gateway at start. `factory.json` cannot set it. With a target set, the gateway records which instruction files each start loaded (`instruction_loads`). With `personas`, the report lists the lessons it would add, and `--open-pr` or `IMPROVE_PROPOSE_OPEN_PR` opens one pull request for an approved lesson (never merged). With `workflows`, it lists the fixed changes that only add care: W2 doubles the plan gate's expiry after repeated expired gates (up to a week), and a typed `--open-pr` opens it only when the plan section of `factory.json` sets the expiry; W1 switches the plan stage on after repeated rejected reviews, or repeated failed repairs, that an active lesson did not stop, and only the gateway timer with `IMPROVE_PROPOSE_OPEN_PR=true` opens it. With a target set, the report also lists the earlier changes in effect, with their causes before and after (ADR 0147). |
| `DELIVERY_ID_TTL_MINUTES` | no | `0` (off) | Answer a repeated sender delivery id with 200 `duplicate`, or 409 `conflict` when the body differs. Expired ids are deleted at startup and every `JOB_LEDGER_PURGE_HOURS`; an id inside this window is never deleted. |
| `WEBHOOK_RATE_LIMIT_PER_MINUTE` | no | `0` (off) | Requests per minute per source. Over the limit gets 429. |
| `WEBHOOK_MAX_AGE_SECONDS` | no | `0` (off) | Refuse old signed deliveries with 401 (incident.io only). |
| `CIRCUIT_FAILURE_THRESHOLD` | no | `0` (off) | Failures in a row before a model or decision provider is skipped. |
| `CIRCUIT_COOLDOWN_SECONDS` | no | `60` | How long a tripped provider is skipped. |
| `COST_PRICING_PATH` | no | the sample `examples/cost/pricing.example.json` | Pricing JSON for per-run cost totals, covering the factory's own model calls and every coding agent run. The sample's currency is `XTS` (the test code), so its numbers are not real spend. Set `none` to turn cost tracking off. |
| `COST_LIMIT` | no | unset (no limit) | Spending limit, in the price list's currency. Before every agent run the factory adds up what finished runs spent this period; once the limit is reached the run is refused and the ticket is held with fault `COST_LIMIT_REACHED`. The run in progress when the limit is crossed can still go over it. Needs cost tracking on. |
| `COST_LIMIT_PERIOD` | no | `month` | `day`, `week` (from Monday) or `month`, in UTC. |
| `SQLITE_DB_PATH` | no | `./data/factory-memory.db` | Lesson store file. The folder is created if missing. |
| `SQLITE_JOURNAL_MODE` | no | `WAL` | `WAL` locally. `DELETE` on network shares such as Azure Files. |
| `REPO_PATH` | no | the factory's own checkout | The repository the factory works on. By default it is the folder the factory runs from, so out of the box it improves itself (ADR 0091). Set it to work on another repository. |
| `REPO_URL` | no | unset | If set and `REPO_PATH` has no `.git`, the gateway clones it at startup. |
| `BASE_BRANCH` | no | `main` | Base for worktrees and PRs. |
| `VERIFY_COMMANDS` | no | `npm run --if-present lint;npm test;npm run build` | `;`-separated. Run without a shell, so no pipes or quotes. `--if-present` makes a project with no `lint` script skip that step instead of failing. |
| `VERIFY_TIMEOUT_MS` | no | `600000` | Time limit for each verify command. |
| `MAX_ATTEMPTS` | no | `3` | Verification attempts before quarantine. 1–3. A ticket may lower it with a `Max attempts: N` line, never raise it. |
| `VCS_PROVIDER` | no | `github` | `github` (needs the `gh` CLI and a login or `VCS_TOKEN`), `azure_devops`, or `none` (push a branch only, no pull request). The offline samples and the tests set `none`. |
| `VCS_TOKEN` | for `github` / `azure_devops` | unset | Sent to git as an auth header, and handed to `gh` or `az` only when that command runs. |
| `VCS_ORG_URL` | for `azure_devops` | unset | For example `https://dev.azure.com/your-org`. |
| `VCS_PROJECT` | for `azure_devops` | unset | Project name. |
| `VCS_REPOSITORY` | for `azure_devops` | unset | Repository name. |
| `AEEP_PR_GATEWAY_ENABLED` | no | `false` | Off keeps AEEP pull-request creation blocked. With it off, nothing is registered and no provider call is made. With it on, the gateway needs `AEEP_GATEWAY_AUTHOR_ID` (the bot account's numeric id), credentials and checks that production does not supply yet, so it logs what is missing and registers nothing; the repair credential must also act as that account. Keep it off until the required gateway check and the ruleset that limits `aeep/**` branches exist; they are not built yet. When fully composed, the gateway opens draft pull requests and the repair job closes strays ([gateway](docs/architecture/aeep-pr-gateway.md)). |
| `AEEP_OPERATOR_TOKEN` | no | not set | Shared token for `npm run factory -- aeep clear-hold`, which clears an AEEP reassignment hold with a reason and records who, when and why. Unset means the recovery route answers nothing, so no person can clear a hold. At least 16 and at most 1017 characters (it travels as `Authorization: Bearer <token>`, which the route reads only up to 1024 characters), with no spaces or other whitespace, different from `WEBHOOK_SECRET`, `EVENTS_READ_TOKEN` and `GATE_APPROVE_TOKEN`, and the same value where the gateway runs and where the command runs. The route is not mounted yet ([gateway](docs/architecture/aeep-pr-gateway.md#reassignment-hold-settlement-and-operator-recovery)). |
| `AEEP_GATEWAY_AUTHOR_ID` | no | empty | Numeric id of the gateway bot account (not its login, App id or installation id). Read only when `AEEP_PR_GATEWAY_ENABLED` is true; with the switch on and this empty, nothing is registered. Passed once to the observer, the repair policy and the repair adapter ([repair job](docs/architecture/aeep-pr-repair-job.md)). |
| `COMMIT_AUTHOR_NAME` | no | `AI Software Factory` | Name on every commit the factory makes. The pull request itself is opened by whichever account `VCS_TOKEN` (or the `gh`/`az` login) belongs to. |
| `COMMIT_AUTHOR_EMAIL` | no | `factory@users.noreply.local` | Email on every commit the factory makes. Use an address your code host knows if commits should link to a real account. |

These are used only by `docker compose`, not by the app: `GATEWAY_PORT`, `TARGET_REPO_PATH`, `OLLAMA_PORT`, and the build args `VCS_CLI` and `RUNNER`.

## Running tests

```sh
npm test                  # vitest, all unit tests
npm run typecheck         # tsc --noEmit
npm run typecheck:scripts # tsc for scripts/
npm run lint              # oxlint
npm run sample:ticket     # offline end-to-end run
npm run replay:golden     # the 5 golden tickets; exits 1 if an outcome changes
npm run factory -- bench --overlay MAX_ATTEMPTS=1   # golden tickets under the defaults and each setup, side by side (docs/guide/benchmarks.md)
```

The tests need no network and no API keys. Hosted adapters are tested against a local fake server. The SQLite tests use a real FTS5 database in a temp folder. The git tests use a real bare repository in a temp folder.

## Docker

```sh
docker compose config                              # check the file
docker compose up --build -d                       # gateway only
docker compose --profile local-models up --build -d # gateway + Ollama
docker compose run --rm gateway npm run doctor     # check the tools inside the image
docker compose ps                                  # health should become "healthy"
```

- The image is multi-stage. Compilers exist only in the builder stage. The base image is pinned by digest.
- It runs as the non-root `node` user, behind `tini` (a tiny init process that forwards signals and reaps agent child processes).
- Agents run as child processes inside the gateway container. No Docker socket is mounted. See [ADR 0018](docs/decisions/0018-container-runtime-topology.md).
- Build args: `RUNNER=codex|none` picks the agent runner baked in. `VCS_CLI=none|github|azure_devops|both` adds `gh` and/or `az`.
- SQLite lives on the `factory-data` volume at `/data`. Models live on the `ollama-models` volume.
- The target repo is bind-mounted from `TARGET_REPO_PATH`.

## Deploy to Azure

**Not verified; do not rely on it yet.** The template compiles in CI, but no deploy has been run against a real Azure subscription. See [what is verified](docs/install-for-another-company.md#8-the-azure-deploy-path-not-verified-do-not-rely-on-it-yet).

`infra/main.bicep` creates:

- Log Analytics
- a Container Apps environment
- an ACR (container registry) with admin login turned off
- a user-assigned managed identity with `AcrPull` and `Key Vault Secrets User`
- a Key Vault (RBAC mode, purge protection on)
- an Azure Files share mounted at `/data`
- the gateway Container App: HTTPS only, 1 replica, startup/liveness/readiness probes, and secrets pulled from Key Vault by reference

**Running cost:** with the defaults above (always on, 1 replica) this is about **$106/month** at real Azure
retail prices. Set `scaleQueueName` (a bicep parameter) to let it scale to zero between tickets instead,
dropping idle cost to near $0. See [docs/decisions/0100-running-cost.md](docs/decisions/0100-running-cost.md)
for the prices, the trade-off, and why a plainer `minReplicas: 0` on its own is not safe here.

Container Apps does not host a model for you. Point `modelLowUrl` and `modelHighUrl` at an OpenAI-compatible endpoint you run.

Short version (full steps in [docs/runbooks/deploy-to-azure.md](docs/runbooks/deploy-to-azure.md)):

```sh
az group create -n rg-aifactory -l uksouth
# First run: build the vault and registry, but not the app.
az deployment group what-if -g rg-aifactory -f infra/main.bicep -p infra/main.bicepparam -p deployApp=false
az deployment group create  -g rg-aifactory -f infra/main.bicep -p infra/main.bicepparam -p deployApp=false
# Add secrets (use "none" for keys you do not have yet).
az keyvault secret set --vault-name <kv> -n webhook-secret --value "$(openssl rand -hex 32)"
az keyvault secret set --vault-name <kv> -n decision-api-key --value none   # also model-low-api-key, model-high-api-key, vcs-token
# Push an image, then deploy the app.
az acr build -r <acr> -t gateway:v1 -f Dockerfile.gateway .
az deployment group what-if -g rg-aifactory -f infra/main.bicep -p infra/main.bicepparam -p gatewayImageTag=gateway:v1
az deployment group create  -g rg-aifactory -f infra/main.bicep -p infra/main.bicepparam -p gatewayImageTag=gateway:v1
```

After that, a separately authorised manual run of `.github/workflows/deploy.yml` on `main` builds, pushes and rolls out the selected commit. Merging or pushing to `main` does not deploy. It logs in with GitHub OIDC (a short-lived federated token), so no Azure secret is stored in GitHub.

## Project layout

```text
.
├── src/
│   ├── gateway/        index (startup, shutdown, wiring), app (HTTP), webhook, triage, review,
│   │                   engine (retry loop), pipeline (steps 2-10), verify, job-queue
│   ├── ports/          decision, model, agent-runner interfaces
│   ├── adapters/       one folder per port; the only place vendor names live
│   ├── memory/         sqlite-store (FTS5 episodes), reflector (distillation)
│   ├── vcs/            git-workspace (worktree, commit, push), pull-request (gh / az)
│   ├── config/         env (zod schema)
│   ├── doctor/         `npm run doctor` tool checks
│   ├── bench/          golden-ticket replay and `factory bench` (ADR 0136)
│   ├── lib/            http, run-command (execFile, no shell)
│   └── logging/        logger (pino with redaction)
├── scripts/            sample-ticket (offline end-to-end run)
├── infra/              main.bicep, main.bicepparam
├── .github/workflows/  ci.yml, deploy.yml
├── docs/               living documentation
├── Dockerfile.gateway, docker-compose.yml, .env.example
└── soul.md             original architecture diagram
```

## Security notes

- **Webhook auth.** Every webhook needs either an HMAC-SHA256 signature of the raw body (`X-Hub-Signature` or `X-Hub-Signature-256`) or the shared secret in `X-Factory-Token`. Both are compared in constant time. Azure DevOps service hooks cannot sign requests, so they use the token header over HTTPS.
- **Input checks.** The body size is capped. Ticket ids must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`, so they cannot build odd paths or branch names.
- **No shell.** Every external command runs through `execFile` with an argument list. Ticket text cannot inject commands.
- **Least privilege for generated code.** Agents get only their tier's endpoint, model and key. Verify commands get only `PATH` and `HOME`. The webhook secret and `VCS_TOKEN` stay in the gateway; `gh` and `az` get the token only for the one command they run.
- **Read-only routes.** The gateway listens on every interface, because webhooks must reach it. So `GET /events`, `/runs`, `/runs/:id`, `/jobs`, `/scans`, `/metrics/summary`, `/inbox` (what waits on a person), `/cost/summary` (spend, token counts, run counts and the spending-limit state) and `/pr-templates` all need `EVENTS_READ_TOKEN` as a Bearer header, compared in constant time. With no token set they are not mounted and answer 404 ([ADR 0129](docs/decisions/0129-cost-route-read-token.md)).
- **Logs.** pino redacts `Authorization`, cookies, signature and token headers, and any `apiKey` field. Request logs keep only method, URL and status. Ticket text is never logged; only the ticket id is.
- **Secrets.** Nothing is hardcoded. On Azure, secrets live in Key Vault and are read by the managed identity.
- **Human gate.** Failed work goes to `quarantine/<ticket>`, never to a PR. A PR approved by the `keyword` review is marked "needs full human review".

## Troubleshooting

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| `Invalid configuration: WEBHOOK_SECRET: is required` | `.env` missing or not loaded | `cp .env.example .env` and set it. |
| `factory.env is no longer read` at startup, or from `config check` | Settings saved by an older version sit in `factory.env`; the factory reads only `.env` (ADR 0122) | Run the `Fix:` line from `npm run factory -- config check`: it moves them into `.env` and makes it private. |
| `the factory needs Node 22.12 or newer, but this is Node 18...` (exit 1) | The first `node` on your PATH is too old | Put Node 22 first on PATH (`nvm use`), then run the command again. |
| `Could not locate the bindings file`, or exit 139 (segfault) on start | Node 22, but the SQLite native addon was built for another Node | Use Node 22, then `npm rebuild better-sqlite3`. See [docs/runbooks/node-native-module-rebuild.md](docs/runbooks/node-native-module-rebuild.md). |
| `401 invalid or missing signature` | Wrong secret, or the body was changed by a proxy | Sign the exact bytes you send. |
| `/readyz` stays `503` | `REPO_URL` clone failed, or the DB cannot open | Check logs for `could not clone`. |
| `spawn <tool> ENOENT` | Tool not on `PATH` | Run `npm run doctor`. Install the tool, or set `AGENT_RUNNER_BIN`. |
| `model provider failed` with `ECONNREFUSED` | No model server | Start one: [docs/runbooks/local-models.md](docs/runbooks/local-models.md). |
| `database is locked` on Azure Files | WAL mode on SMB | Set `SQLITE_JOURNAL_MODE=DELETE` (the Bicep does this). |
| Ticket keeps landing in `quarantine/` | Tests fail 3 times | Follow [docs/runbooks/quarantined-branch-triage.md](docs/runbooks/quarantined-branch-triage.md). |

## Roadmap

- Measure token cost per ticket, with and without the decision layer. Not done yet; the cost meter exists ([docs/runbooks/cost-tracking.md](docs/runbooks/cost-tracking.md)) and the first experiment is [the offline baseline](docs/experiments/0001-offline-sample-baseline.md).
- Move the queue to Azure Service Bus so more than one replica can share it. Queued tickets already survive a restart through the job ledger ([docs/runbooks/job-ledger.md](docs/runbooks/job-ledger.md)); the queue itself is still one in-memory queue per process.
- Inject AST context (Tree-sitter / Repomix) into prompts. Not built yet.
- A per-agent-container topology for runners that need one (see ADR 0018).
- Creating, editing and moving tickets on Jira and Azure Boards. Write-back is done for GitHub Issues, Jira and Azure Boards: set `TICKET_WRITE_BACK=on` and the factory posts each ticket's result as one comment on the ticket it came from ([guide](docs/guide/write-back.md), ADR 0131); the `jira` and `azure-devops-boards` ticket adapters can only comment so far.

## Documentation

- [docs/README.md](docs/README.md): index of all docs
- [docs/faq.md](docs/faq.md): common questions, answered from the code
- [docs/build-this.md](docs/build-this.md): build this project from an empty folder, in order

## Licence

MIT. See [LICENSE](LICENSE). Built by [iCode.net Limited](https://icode.net).
