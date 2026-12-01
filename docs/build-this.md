# Build this project, step by step

This page builds the AI Software Factory in the order it was designed. At the end you have:

- a gateway (a small web server) that takes a ticket, defect or signal and turns it into a verified git branch, a cited diagnosis, or a reviewed risk ticket;
- every safety and ops guard switched on and checked;
- a container image that runs the same gateway;
- a checked Azure template you can deploy later.

Each step says what it is for, which files to read, the exact commands, and a **Check it worked** line. Every check line comes from a real run on 2026-10-23 (Node 22.20.0, Linux under WSL). Where a command was not run here, the step says **not run here** and why.

The order follows the decision records (ADRs, short notes on why the code is the way it is) in [decisions/](decisions/). Read [architecture/overview.md](architecture/overview.md) first for the big picture, and [glossary.md](glossary.md) for terms.

## Before you start

You need:

- Node 22 (`.nvmrc` says `22`). The SQLite library only loads on the Node version it was built for. See [ADR 0006](decisions/0006-pinned-node-version-and-better-sqlite3.md).
- git, and `openssl` (to make random secrets and sign test requests).
- `curl`, to talk to the running gateway.
- For step 30 only: Docker. For step 31 only: the Azure CLI (`az`) with Bicep.

Rules for every step:

- Apply settings for this session only. Use `export` in your shell or a variable in front of one command. Do not edit global config.
- Never write a secret into a file. Make it in the shell with `openssl rand -hex 32`.
- Put temp folders under `$TMPDIR` and delete them at the end (step 32).

## Step 1. Get the code and install it

**Goal:** a clean copy with its dependencies installed.

**Read:** `package.json` (scripts and pinned engine), `.nvmrc`.

```sh
export PATH="$HOME/.local/node/bin:$PATH"   # or: nvm use. Any Node 22 bin folder works.
node -v
git clone <your copy of the repo> ai-software-factory
cd ai-software-factory
npm ci
node -e "require('better-sqlite3')"
node -e "const D=require('better-sqlite3');new D(':memory:').exec('CREATE VIRTUAL TABLE t USING fts5(x)');console.log('fts5 ok')"
```

Keep the folder name `ai-software-factory`. One test (`src/cli/commands/demo.test.ts`) checks that the repo root ends with that name. In a folder with another name, `npm test` fails 1 of 897 tests.

**Check it worked:** `node -v` prints `v22.20.0`. `npm ci` exits 0 with `found 0 vulnerabilities`. Both `node -e` lines exit 0, and the second prints `fts5 ok`. If the first fails, follow [runbooks/node-native-module-rebuild.md](runbooks/node-native-module-rebuild.md).

The clone here was made from a local copy of the repo.

## Step 2. Ports and config

**Goal:** fixed interfaces for every outside service, and one typed settings file.

A port is a small interface (for example "ask a model"). An adapter is one implementation of it (one vendor or one tool). Settings are read once at startup and checked by zod (a typed validator), so a bad value stops the process with a clear message.

**Read:** `src/ports/*.ts`, `src/config/env.ts`, `src/adapters/registry.ts`, `.env.example`. Decisions: [ADR 0015](decisions/0015-provider-adapters-and-ports.md) (ports and adapters), [ADR 0017](decisions/0017-vendor-neutral-configuration.md) (setting names name the role, never the vendor).

```sh
npm run typecheck
npx vitest run src/config src/adapters/registry.test.ts
```

**Check it worked:** `typecheck` exits 0. The tests exit 0 with `Tests 59 passed (59)`.

## Step 3. Free local defaults and the doctor

**Goal:** a fresh copy runs with no account, no key and no bill, and one command checks the tools.

**Read:** `src/doctor/`, `src/config/env.ts` (defaults). Decision: [ADR 0016](decisions/0016-open-source-free-defaults.md). The defaults are the `keyword` decision adapter (rules, offline), a local Ollama model server for both tiers, the `codex` runner and `VCS_PROVIDER=none` (push a branch, no pull request).

```sh
npm run build
npm run doctor
npx vitest run src/doctor
```

**Check it worked:** `build` exits 0 and fills `dist/`. `doctor` exits 0 and prints `ok` on every line, for example `ok    sqlite-fts5   sqlite 3.53.4, fts5 MATCH returned 1 row`. If the default runner is not installed you get a `FAIL runner:codex` line and exit 1. The doctor tests print `Tests 27 passed (27)`.

## Step 4. Model, decision and agent adapters

**Goal:** the three ports the ticket flow needs, each with a free default and a fallback chain.

- **Decision port:** small typed questions, such as "does this need code?" and "low or high tier?". Any adapter that fails falls back to `keyword`. See [ADR 0001](decisions/0001-typed-triage-before-llm.md).
- **Model port:** low and high tiers, each an OpenAI-compatible endpoint by default.
- **Agent runner port:** the coding CLI that edits files in a git worktree (a second checkout of the same repo). The gateway owns every commit and push. See [ADR 0003](decisions/0003-git-worktree-isolation-via-scion.md) and [ADR 0018](decisions/0018-container-runtime-topology.md).

**Read:** `src/adapters/model/`, `src/adapters/decision/`, `src/adapters/agent/runners.ts`, `src/vcs/git-workspace.ts`.

```sh
npx vitest run src/adapters/model src/adapters/decision src/adapters/agent
```

**Check it worked:** exit 0, `Tests 78 passed (78)`. Hosted adapters are tested against a local fake server only.

## Step 5. Memory and lessons

**Goal:** when a run fails and then heals, store a one-line lesson, and give the next similar ticket the best two lessons.

The store is SQLite with FTS5 (its built-in full-text search), ranked by BM25 (a standard relevance score). No vector database.

**Read:** `src/memory/sqlite-store.ts`, `src/memory/reflector.ts`, [architecture/data-model.md](architecture/data-model.md). Decision: [ADR 0002](decisions/0002-sqlite-fts5-episodic-memory.md).

```sh
npx vitest run src/memory src/safety
npm run sample:ticket
```

`sample:ticket` builds a throwaway git repo in `$TMPDIR` and runs one ticket offline: keyword decisions, the `fake` model and the `scripted` runner. The first attempt fails on purpose, so you see verify, heal, review and a stored lesson.

**Check it worked:** the tests exit 0 with `Tests 47 passed (47)`. The sample exits 0 and prints `outcome: {"status":"branch_pushed","ticketId":"SAMPLE-1","attempts":2,"branch":"ai-factory/sample-1"}` and `lessons stored: [ 'Run the failing test locally and change only the code it names' ]`.

## Step 6. Webhook intake and the queue

**Goal:** a signed web request (webhook) comes in, the gateway replies `202` at once, and the ticket runs in the background, one at a time.

The signature is an HMAC (a keyed hash) of the exact body, made with `WEBHOOK_SECRET`.

**Read:** `src/gateway/app.ts`, `src/gateway/webhook.ts`, `src/gateway/job-queue.ts`, `src/gateway/index.ts`.

```sh
npx vitest run src/gateway/webhook.test.ts src/gateway/app.test.ts src/gateway/job-queue.test.ts
```

Now run the real gateway against a throwaway target repo. Use one shell for the setup and a second shell for the server; export the same variables in both.

```sh
export W="$(mktemp -d "${TMPDIR:-/tmp}/asf-XXXXXX")"
git init -q --bare "$W/origin.git"
git clone -q "$W/origin.git" "$W/target"
git -C "$W/target" -c user.email=demo@example.test -c user.name=demo commit -q --allow-empty -m init
git -C "$W/target" branch -M main && git -C "$W/target" push -q origin main
mkdir -p "$W/attempts/1" && echo "# Demo (fixed)" > "$W/attempts/1/README.md"

export WEBHOOK_SECRET="$(openssl rand -hex 32)" EVENTS_READ_TOKEN="$(openssl rand -hex 32)"
export PORT=3917 SQLITE_DB_PATH="$W/db/factory.db" REPO_PATH="$W/target" \
  AGENT_RUNNER=scripted AGENT_RUNNER_SCRIPT_DIR="$W/attempts" VERIFY_COMMANDS="git status" VCS_PROVIDER=none \
  JOB_LEDGER_ENABLED=true DELIVERY_ID_TTL_MINUTES=60 WEBHOOK_RATE_LIMIT_PER_MINUTE=60 \
  TICKET_DIR="$W/tickets" NOTIFY_DIR="$W/notices"
node dist/gateway/index.js            # second shell; stop it later with Ctrl+C
```

The `scripted` runner copies `$W/attempts/1/*` into the worktree on the first attempt. Here it was used so no model or coding CLI is needed. The ledger, delivery-id and rate-limit settings are for steps 16 to 18.

In the first shell:

```sh
curl -s localhost:3917/healthz
curl -s localhost:3917/readyz
BODY='{"issue":{"key":"DEMO-1","fields":{"summary":"Fix typo in README"}}}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')
curl -s -X POST localhost:3917/webhooks/jira-or-ado -H 'Content-Type: application/json' -H "X-Hub-Signature: sha256=$SIG" -d "$BODY"
curl -s -X POST localhost:3917/webhooks/jira-or-ado -H 'Content-Type: application/json' -H "X-Hub-Signature: sha256=00" -d "$BODY"
git -C "$W/origin.git" branch -a
```

**Check it worked:** the tests print `Tests 64 passed (64)`. `healthz` returns `{"status":"ok"}` and `readyz` returns `{"status":"ready"}`, both `200`. The signed post returns `202` with `{"status":"queued","ticketId":"DEMO-1"}`. The bad signature returns `401` with `{"error":"invalid or missing signature"}`. A few seconds later the bare repo lists `ai-factory/demo-1`, and the server log has `branch pushed; no PR provider configured`.

The gateway run here used a seed commit that held a `README.md` file. The empty-commit setup above was run on its own afterwards; each line exited 0 and the bare repo listed `main`.

## Step 7. The workflow engine

**Goal:** one small in-process engine that runs any workflow as ordered steps, with retries, a cap, quarantine for failed work, hooks and clean-up.

**Read:** `src/workflows/engine.ts`, `src/workflows/ticket-to-pr.ts`, `src/gateway/engine.ts` (verify and heal loop), [architecture/workflows.md](architecture/workflows.md). Decisions: [ADR 0019](decisions/0019-workflow-engine.md), [ADR 0058](decisions/0058-heal-no-progress-stop.md).

```sh
npx vitest run src/workflows/engine.test.ts src/workflows/ticket-to-pr.test.ts src/gateway/engine.test.ts src/gateway/pipeline.test.ts
npm run sample:workflow
```

**Check it worked:** the tests print `Tests 85 passed (85)`. The sample exits 0 with `outcome: {"status":"branch_pushed","ticketId":"SAMPLE-2","attempts":2,"branch":"ai-factory/sample-2"}`.

## Step 8. Personas and hooks

**Goal:** agent roles are files that code enforces, and teams can add checks at fixed points without editing the pipeline.

A persona file sets a role's tier, allowed tools and allowed paths. A project may only narrow a persona, never widen it. A hook gets a read-only, masked view and answers continue, block or annotate. The one built-in hook, `protected-paths`, blocks a pull request that touches the listed paths.

**Read:** `personas/*.md` (eight defaults), `src/personas/`, `src/hooks/`, [architecture/personas.md](architecture/personas.md), [architecture/hooks.md](architecture/hooks.md). Decisions: [ADR 0012](decisions/0012-personas-as-enforced-files.md), [ADR 0020](decisions/0020-persona-enforcement-narrow-only.md), [ADR 0041](decisions/0041-persona-id-in-agent-request.md), [ADR 0014](decisions/0014-pipeline-hooks.md).

```sh
npx vitest run src/personas src/hooks src/gateway/personas-hooks.test.ts
PERSONAS_DIR=./personas npm run -s doctor
```

**Check it worked:** the tests print `Tests 78 passed (78)`. The doctor exits 0 with `ok    personas      8 loaded from ./personas, 0 narrowed by project files`. With `HOOKS_ENABLED=protected-paths HOOK_PROTECTED_PATHS='infra/**'` set, the server log says `pipeline hooks enabled` (seen in step 12's run).

## Step 9. Run events and the live stream

**Goal:** every run writes small, masked events, and a read-only API shows runs and streams new events.

Six event types: `run.started`, `step.started`, `step.finished`, `step.failed`, `gate.waiting`, `run.finished`. The stream uses server-sent events (one long HTTP response that the server keeps writing to). The routes exist only when `EVENTS_READ_TOKEN` is set.

**Read:** `src/events/`, `src/ports/run-event.ts`. Decision: [ADR 0021](decisions/0021-run-events-and-live-stream.md).

```sh
npx vitest run src/events
npm run sample:events
```

With the step 6 gateway still running:

```sh
curl -s -H "Authorization: Bearer $EVENTS_READ_TOKEN" localhost:3917/runs
curl -s -o /dev/null -w '%{http_code}\n' localhost:3917/runs
timeout 3 curl -s -N -H "Authorization: Bearer $EVENTS_READ_TOKEN" localhost:3917/events
```

**Check it worked:** the tests print `Tests 53 passed (53)`. The sample exits 0 with `"eventCount": 9` and `secrets found in the database file: none`. `/runs` lists `"runId":"ticket-to-pr:DEMO-1:…","status":"succeeded","eventCount":12`. Without the token it answers `401`. The stream opens with `retry: 5000`, then `timeout` ends it.

## Step 10. Ticket templates

**Goal:** refuse a ticket that misses required fields, with a `400` that names them, instead of guessing.

**Read:** `templates/*.json`, `src/templates/`, [runbooks/ticket-templates.md](runbooks/ticket-templates.md). Decision: [ADR 0022](decisions/0022-ticket-templates.md).

```sh
npx vitest run src/templates
TICKET_TEMPLATE_DIR=./templates npm run -s doctor
```

The live check runs in step 12, where the gateway restarts with `TICKET_TEMPLATE_DIR=./templates`.

**Check it worked:** the tests print `Tests 25 passed (25)`. The doctor prints `ok    ticket-templates  ./templates: defect, signal, ticket`. Live, a Story with no criteria returns `400` with `"missing":["acceptanceCriteria"]`. The same ticket with an `Acceptance criteria` section returns `202`.

## Step 11. Pluggable sources, the router, chaining and dedupe

**Goal:** many inputs become one neutral `WorkEvent`; a rules file picks the workflow; one workflow may hand off to another; repeats are dropped.

- Sources listen on `POST /sources/<id>`. The default `generic-json` source is our own format: [architecture/generic-json-format.md](architecture/generic-json-format.md).
- Rules are JSON, first match wins, and the last rule must be a default.
- A chain has a hop limit (default 3) and refuses a cycle.
- Dedupe drops an event whose fingerprint (a short id for "the same problem") was seen inside `DEDUPE_WINDOW_MINUTES`.
- Ticket and notice outputs write files by default.

**Read:** `src/adapters/source/`, `src/router/`, `src/dedupe/`, `src/adapters/ticket/`, `src/adapters/notify/`, [architecture/pluggable-edges.md](architecture/pluggable-edges.md). Decisions: [ADR 0010](decisions/0010-neutral-work-event.md), [ADR 0011](decisions/0011-workflow-routing-and-chaining.md), [ADR 0023](decisions/0023-source-adapters-from-published-docs.md), [ADR 0024](decisions/0024-json-routing-rules.md), [ADR 0025](decisions/0025-chain-dispatch-and-fingerprint-dedupe.md), [ADR 0026](decisions/0026-file-first-ticket-and-notify-adapters.md).

```sh
npx vitest run src/adapters/source src/adapters/ticket src/adapters/notify src/router src/dedupe
npm run sample:chain
cat > "$W/rules.json" <<'EOF'
{ "version": 1, "rules": [
  { "id": "defects", "match": { "kinds": ["defect"] }, "workflow": "defect-responder" },
  { "id": "tickets", "match": { "kinds": ["ticket"] }, "workflow": "ticket-to-pr" },
  { "id": "fallback", "match": {}, "workflow": "log-only", "default": true } ] }
EOF
ROUTING_RULES_PATH="$W/rules.json" npm run -s doctor
echo '{"version":1,"rules":[{"id":"x","match":{},"workflow":"nope"}]}' > "$W/badrules.json"
ROUTING_RULES_PATH="$W/badrules.json" npm run -s doctor
```

With the step 6 gateway still running, send one generic-json event twice:

```sh
body='{"version":1,"id":"evt-1","kind":"defect","title":"Basket total is wrong"}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -s -X POST localhost:3917/sources/generic-json -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$body"
curl -s -X POST localhost:3917/sources/generic-json -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$body"
```

**Check it worked:** the tests print `Tests 72 passed (72)`. The sample exits 0 and shows `"kind":"handoff_refused",…"reason":"cycle"` and `"kind":"dropped_duplicate"`. The good rules give `ok    routing-rules`. The bad rules exit 1 with `FAIL  routing-rules … the last rule must have "default": true so every event goes somewhere`. The first post returns `202` with `"accepted":1`; the repeat returns `202` with `"accepted":0`. With no rules file, the log says `event logged; no workflow`.

## Step 12. Human gates

**Goal:** a workflow pauses for a named person, the pause survives a restart, and every decision lands in an append-only audit log.

The `/gates` routes exist only when `GATE_APPROVE_TOKEN` is set. It must be at least 16 characters and differ from the other two tokens.

**Read:** `src/gate/`, [architecture/human-gates.md](architecture/human-gates.md), [runbooks/human-gates.md](runbooks/human-gates.md). Decisions: [ADR 0013](decisions/0013-persisted-human-gates-with-audit-log.md), [ADR 0030](decisions/0030-sqlite-gate-store.md), [ADR 0031](decisions/0031-gate-resume-by-tail-runtime.md), [ADR 0032](decisions/0032-shared-gate-approve-token.md).

```sh
npx vitest run src/gate
```

Stop the gateway (Ctrl+C). Restart it with gates, templates, personas, hooks, rules, retrieval and pricing on, and a fresh database:

```sh
mkdir -p "$W/rdocs" && printf 'Basket total\nThe basket total adds the voucher in basket/total.ts.\n' > "$W/rdocs/basket.md"
export GATE_APPROVE_TOKEN="$(openssl rand -hex 32)" TICKET_TEMPLATE_DIR=./templates PERSONAS_DIR=./personas \
  ROUTING_RULES_PATH="$W/rules.json" RETRIEVAL_DOCS_DIR="$W/rdocs" HOOKS_ENABLED=protected-paths HOOK_PROTECTED_PATHS='infra/**' \
  COST_PRICING_PATH=./examples/cost/pricing.example.json CIRCUIT_FAILURE_THRESHOLD=3 SQLITE_DB_PATH="$W/db2/factory.db"
node dist/gateway/index.js            # second shell
```

Then:

```sh
curl -s -o /dev/null -w '%{http_code}\n' localhost:3917/gates
curl -s -H "Authorization: Bearer $GATE_APPROVE_TOKEN" localhost:3917/gates
SQLITE_DB_PATH="$SQLITE_DB_PATH" npx tsx scripts/audit-export.ts --format json
```

**Check it worked:** the tests print `Tests 166 passed (166)`. Before the token was set, `/gates` answered `404`. After, it answers `401` with no token and `200` with `{"gates":[]}` with it. The export exits 0 and prints `[]`. The log has `personas loaded and enforced` and `pipeline hooks enabled`. A gate that pauses, gets approved and resumes is shown by `npm run sample:defect` in step 14.

## Step 13. Retrieval and owner lookup

**Goal:** search past lessons and a docs folder with citations, and suggest who owns the code.

Retrieval reuses FTS5 and cuts each doc into overlapping 30-line windows. Owners come from a CODEOWNERS file, then `git blame`, or a static map, in the order of `OWNER_RESOLVERS`.

**Read:** `src/retrieval/fts5-retriever.ts`, `src/owner/`. Decisions: [ADR 0033](decisions/0033-fts5-retriever-with-citations.md), [ADR 0034](decisions/0034-owner-resolver-chain.md).

```sh
npx vitest run src/retrieval src/owner
RETRIEVAL_DOCS_DIR="$W/rdocs" npm run -s doctor
```

**Check it worked:** the tests print `Tests 29 passed (29)`. The doctor prints `ok    retrieval-docs    …/rdocs`.

## Step 14. The defect-responder workflow

**Goal:** answer a defect with a cited diagnosis and a suggested owner, and try a fix only after a person confirms the gate.

**Read:** `src/workflows/defect-responder.ts`, `scripts/sample-defect.ts`. Decision: [ADR 0035](decisions/0035-defect-responder-workflow.md).

```sh
npx vitest run src/workflows/defect-responder.test.ts
npm run sample:defect
```

With the step 12 gateway running, send a defect. The rules route it to `defect-responder`:

```sh
body='{"version":1,"id":"evt-9","kind":"defect","title":"Basket total ignores the voucher","severity":"high","environment":"production","service":"basket","body":"Steps to reproduce:\n1. Add two items\n\nSeverity: high\n\nExpected: total drops"}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl -s -X POST localhost:3917/sources/generic-json -H 'content-type: application/json' -H "x-factory-signature-256: sha256=$sig" -d "$body"
curl -s -H "Authorization: Bearer $EVENTS_READ_TOKEN" localhost:3917/runs
```

**Check it worked:** the tests print `Tests 20 passed (20)`. The sample exits 0 and shows `model calls: 2 (first reply rejected: uncited claim)`, `gate#1:paused`, then `resume: resumed fix -> completed`. It ends with `raw payload reached the model: false` and `email reached the model: false`. Live, the post returns `202`. The run passes `triage` and `retrieve`, then ends `failed` at the model call with `model provider ollama unavailable: HTTP 404`, because no model server ran here. With a model server ([runbooks/local-models.md](runbooks/local-models.md)) it would reach the gate: **not run here** (no model server installed).

## Step 15. The risk-capture workflow

**Goal:** read what a team wrote, score possible risks against the team's own taxonomy, and draft tickets behind two human gates.

**Read:** `src/risk/`, `src/workflows/risk-capture.ts`, `examples/risk/`, [architecture/risk-capture.md](architecture/risk-capture.md), [runbooks/risk-capture.md](runbooks/risk-capture.md). Decision: [ADR 0040](decisions/0040-risk-taxonomy-and-retention.md).

```sh
npx vitest run src/risk src/workflows/risk-capture.test.ts
npm run sample:risk
RISK_TAXONOMY_PATH=./examples/risk/taxonomy.json RISK_PROJECTS=acme-widgets npm run -s doctor
```

**Check it worked:** the tests print `Tests 49 passed (49)`. The sample exits 0 and ends with `email reached the model: false`, `phone reached the model: false` and `stored signals: 4`. The doctor prints `ok    risk-taxonomy`, `ok    risk-projects     acme-widgets` and `ok    risk-retention    30 day(s)`. The workflow is not wired into the gateway yet, so there is no live check.

## Hardening, steps 16 to 28

These steps make the gateway safe to leave running. Each guard is off by default (`0` or empty), so turning one on is a choice.

## Step 16. Job ledger

**Goal:** save each job before the `202` reply, and queue unfinished jobs again at startup.

**Read:** `src/ledger/job-ledger.ts`, [runbooks/job-ledger.md](runbooks/job-ledger.md). Decision: [ADR 0050](decisions/0050-durable-job-ledger.md).

```sh
npx vitest run src/ledger
node -e "const D=require('better-sqlite3');console.table(new D(process.argv[1],{readonly:true}).prepare('select job_key,source,state from job_ledger').all())" "$W/db/factory.db"
```

**Check it worked:** the tests print `Tests 27 passed (27)` (this also covers steps 17 and 18). The table from the step 6 run shows two rows, `DEMO-1 jira-or-ado done` and `generic-json:evt-1 generic-json done`. A crash and restart was not run: the recovery path is covered by unit tests only.

## Step 17. Delivery ids

**Goal:** a sender's retry of a delivery that already ran gets `200 duplicate`, not a second run.

Only header names from the vendors' published docs are read. The list is `DELIVERY_ID_HEADERS` in `src/gateway/webhook.ts`.

**Read:** `src/ledger/delivery-ids.ts`. Decision: [ADR 0051](decisions/0051-delivery-id-idempotency.md).

With the step 12 gateway running (`DELIVERY_ID_TTL_MINUTES=60`):

```sh
BODY='{"issue":{"key":"DEMO-3","fields":{"summary":"Add a greet helper","issuetype":{"name":"Story"},"description":"Acceptance criteria\n- greet returns Hello"}}}'
SIG=$(printf %s "$BODY" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" | awk '{print $2}')
for i in 1 2; do curl -s -X POST localhost:3917/webhooks/jira-or-ado -H 'Content-Type: application/json' -H "X-Hub-Signature: sha256=$SIG" -H 'X-Atlassian-Webhook-Identifier: dlv-1' -d "$BODY"; echo; done
```

**Check it worked:** the first call returns `202` with `{"status":"queued","ticketId":"DEMO-3"}`. The second returns `200` with `{"status":"duplicate","ticketId":"DEMO-3"}`.

## Step 18. Rate limit and signed-timestamp age

**Goal:** cap requests per minute per source, and refuse old replays where the sender signs the send time.

The limit is a token bucket (a counter that refills evenly over time). Over the limit gets `429`. The age check (`WEBHOOK_MAX_AGE_SECONDS`) applies only to `incident-io`, the one source that signs its timestamp.

**Read:** `src/ledger/rate-limit.ts`. Decisions: [ADR 0052](decisions/0052-webhook-rate-limit.md), [ADR 0053](decisions/0053-signed-timestamp-max-age.md).

With `WEBHOOK_RATE_LIMIT_PER_MINUTE=60`:

```sh
for i in $(seq 1 70); do curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:3917/sources/nope -d x; done | sort | uniq -c
```

**Check it worked:** `60 404` (unknown source) then `10 429`. The age check was covered by unit tests only, not by a live signed delivery.

## Step 19. Redact before storing

**Goal:** every stored text column is masked, and a test fails when a new one is not.

**Read:** `src/events/redact.ts`, `src/gate/redact.ts`, `src/lib/redaction-coverage.test.ts`. Decision: [ADR 0054](decisions/0054-redact-before-persist-audit.md).

```sh
npx vitest run src/lib/truncate.test.ts src/lib/redaction-coverage.test.ts
```

**Check it worked:** exit 0, `Tests 23 passed (23)` (this also covers step 22).

## Step 20. Typed agent results

**Goal:** a runner returns `ok`, `failed`, `timed_out` or `policy_refused`, so a failed run is parked with its work kept instead of lost.

**Read:** `src/ports/agent-runner.ts`, `src/adapters/agent/runners.ts`. Decision: [ADR 0055](decisions/0055-typed-agent-run-result.md).

```sh
npx vitest run src/adapters/agent/runners.test.ts src/adapters/agent/stream-command.test.ts
```

**Check it worked:** exit 0, `Tests 21 passed (21)` (this also covers step 21).

## Step 21. Idle timeout

**Goal:** quarantine the implement or verify step when the agent prints nothing for `AGENT_IDLE_TIMEOUT_MS`.

Each output chunk from `streamCommand` counts as a heartbeat. The `scripted` runner prints nothing, so never combine it with an idle timeout.

**Read:** `src/adapters/agent/stream-command.ts`. Decision: [ADR 0056](decisions/0056-agent-idle-timeout.md).

**Check it worked:** covered by the step 20 tests. A live hung agent was **not run here** (no real agent run).

## Step 22. Head and tail trimming

**Goal:** when long text is cut, keep both the start and the end, where the failure usually is.

`headTail(text, maxBytes)` puts `[... N bytes omitted ...]` in the middle.

**Read:** `src/lib/truncate.ts`. Decision: [ADR 0057](decisions/0057-head-tail-truncation.md).

**Check it worked:** covered by the step 19 tests.

## Step 23. Lesson scan, merge and aging

**Goal:** a lesson that looks like a prompt injection is quarantined and never recalled; near-copies merge; stale lessons rank lower.

**Read:** `src/safety/lesson-patterns.ts`, `src/safety/lesson-scanner.ts`, `src/memory/lesson-similarity.ts`. Decision: [ADR 0059](decisions/0059-lesson-safety-and-aging.md).

```sh
npx vitest run src/safety src/memory/lesson-similarity.test.ts
```

**Check it worked:** exit 0, `Tests 17 passed (17)`.

## Step 24. Circuit breaker

**Goal:** after `CIRCUIT_FAILURE_THRESHOLD` failures in a row, skip a failing provider for `CIRCUIT_COOLDOWN_SECONDS` instead of waiting out every timeout.

A circuit breaker is a switch that stops calling a failing service for a while.

**Read:** `src/adapters/model/circuit-breaker.ts`, `src/adapters/decision/circuit-breaker.ts`. Decision: [ADR 0060](decisions/0060-provider-circuit-breaker.md).

```sh
npx vitest run src/adapters/model/circuit-breaker.test.ts src/adapters/decision/circuit-breaker.test.ts
```

**Check it worked:** exit 0, `Tests 12 passed (12)`. The step 12 gateway started with `CIRCUIT_FAILURE_THRESHOLD=3`, but no breaker tripped live.

## Step 25. Cost tracking

**Goal:** total the tokens and cost of model calls per run, from a price list you supply, with an honest status (`actual`, `estimated` or `unknown`).

**Read:** `src/cost/`, `examples/cost/pricing.example.json` (invented prices, test currency `XTS`), [runbooks/cost-tracking.md](runbooks/cost-tracking.md). Decisions: [ADR 0061](decisions/0061-per-run-cost-tracking.md), [ADR 0062](decisions/0062-run-costs-table-migration.md).

```sh
npx vitest run src/cost
SQLITE_DB_PATH="$W/db2/factory.db" npm run -s cost:report -- --last 5
```

**Check it worked:** the tests print `Tests 32 passed (32)`. The report exits 0 and lists `ticket-to-pr  ticket-to-pr:DEMO-3:…  actual  0.000000 XTS  0  0  0`. It shows zero because the scripted run made no model call. A real cost total was **not run here** (no model server).

## Step 26. Golden replay

**Goal:** five invented tickets run through the real workflow, offline, and must end exactly as their files say.

**Read:** `examples/golden/*.json`, `scripts/replay-golden.ts`, [runbooks/golden-replay.md](runbooks/golden-replay.md). Decision: [ADR 0063](decisions/0063-golden-ticket-replay.md).

```sh
npm run replay:golden
```

**Check it worked:** exit 0, the last line is `5/5 golden tickets match`.

## Step 27. Pinned versions

**Goal:** a moved tag on a base image or a CI action cannot change what runs with your tokens.

**Read:** `Dockerfile.gateway`, `docker-compose.yml`, `.github/workflows/ci.yml`, `.github/workflows/deploy.yml`. Decision: [ADR 0064](decisions/0064-supply-chain-pinning-and-runtime-files.md).

```sh
grep -n '@sha256' Dockerfile.gateway docker-compose.yml
grep -n 'uses:' .github/workflows/ci.yml
```

**Check it worked:** the base image, the Dockerfile syntax image and the compose model image each show `@sha256:…`. Every `uses:` line ends in a 40-character commit hash with the tag as a comment, for example `actions/checkout@3d3c42e5… # v7.0.1`.

## Step 28. Full local gate

**Goal:** run the same checks CI runs, plus the repo's own hook scripts.

**Read:** `.agents/README.md`, `.agents/hooks/`.

```sh
npm run typecheck && npm run typecheck:scripts && npm run lint && npm test
sh .agents/hooks/secret-scan.sh
sh .agents/hooks/docs-sync-check.sh
sh .agents/hooks/vendor-name-check.sh > /dev/null; echo $?
```

`npm run hooks:install` would set `core.hooksPath` in the repo's git config. That outlives the session, so it was **not run here**.

**Check it worked:** all four npm scripts exit 0; `npm test` prints `Test Files  95 passed (95)` and `Tests  897 passed (897)`. `secret-scan: no secrets found in staged files.` `docs-sync-check: ok.` The vendor check prints `0`.

## Step 28a. Reviewer findings and a review panel

**Goal:** when the review rejects a change, the repair run is told which file is wrong and why. Two reviewers can be required to agree. Both are off by default.

**Read:** `src/gateway/agent-review.ts`, `src/gateway/engine.ts` (`refinementPrompt`), `personas/reviewer.md`, `personas/code-reviewer.md`. Decision: [ADR 0072](decisions/0072-reviewer-findings-and-panel.md).

```sh
npx vitest run src/gateway/agent-review.test.ts src/gateway/engine.test.ts src/personas src/config
REVIEWER_ADAPTER=persona-agent WEBHOOK_SECRET="$(openssl rand -hex 32)" npm run -s factory -- config check
REVIEWER_ADAPTER=persona-agent PERSONAS_DIR=./personas REVIEW_PANEL=reviewer,code-reviewer WEBHOOK_SECRET="$(openssl rand -hex 32)" npm run -s factory -- config check
```

**Check it worked:**

- tests: the agent-review file passes 28 tests, including the re-ask cases.
- the first `config check` exits 1 and says `REVIEWER_ADAPTER=persona-agent needs PERSONAS_DIR`.
- the second exits 0.
- **Not run:** a real reviewer agent against a real model. The tests use scripted runners, so reviewer quality is unverified.

## Step 28b. Change risk

**Goal:** every finished change gets a measured size and risk, so a reviewer sees what could break before reading the diff. It is off by default.

**Read:** `src/change-risk/measure.ts`, `src/workflows/ticket-to-pr.ts` (`dispatch`). Decision: [ADR 0073](decisions/0073-change-risk-measure.md).

```sh
npx vitest run src/change-risk src/workflows/ticket-to-pr.test.ts
WEBHOOK_SECRET="$(openssl rand -hex 32)" CHANGE_RISK_MODE=block npm run -s factory -- config check
WEBHOOK_SECRET="$(openssl rand -hex 32)" CHANGE_RISK_MODE=hold npm run -s factory -- config check
```

**Check it worked:**

- tests: 28 in `src/change-risk` pass, and the pipeline file passes.
- the first `config check` exits 1 and names `CHANGE_RISK_MODE`; the second exits 0.
- **Not run:** a real ticket through a real model with the mode on. The thresholds are starting values with no real-run data behind them.

## Step 28c. The prepare step and the command check

**Goal:** a fresh worktree is made ready before the agent starts, and a missing program is found by the doctor before the first ticket.

**Read:** `src/workflows/ticket-to-pr.ts` (`implement`), `src/doctor/pipeline-checks.ts`. Decision: [ADR 0074](decisions/0074-workspace-prepare-step.md).

```sh
npx vitest run src/doctor/pipeline-checks.test.ts src/workflows/ticket-to-pr.test.ts src/cli
PREPARE_COMMANDS="no-such-tool-xyz install" npm run -s factory -- doctor
PREPARE_COMMANDS="npm ci" npm run -s factory -- doctor
```

**Check it worked:**

- the first `doctor` prints `FAIL  prepare-commands  not found on PATH: no-such-tool-xyz`, then a `Fix:` line with the command in single quotes, and exits 1.
- the second prints `ok    prepare-commands  npm found on PATH` and exits 0.
- **Not run:** a real `npm ci` inside a real worktree through the gateway.

## Step 28d. A different runner for each kind of run

**Goal:** the first edit, the repairs and the reviews can each use a different agent runner, so a reviewer does not share the writer's blind spots. Off by default.

**Read:** `src/adapters/registry.ts` (`buildAgentRunner`), `src/ports/agent-runner.ts` (`AgentRole`). Decision: [ADR 0075](decisions/0075-agent-runner-per-role.md).

```sh
npx vitest run src/adapters/registry.test.ts src/doctor/checks.test.ts src/gateway/engine.test.ts
AGENT_RUNNER_REVIEW=claude-code npm run -s factory -- doctor
AGENT_RUNNER_REVIEW=scion npm run -s factory -- doctor
```

**Check it worked:**

- the first `doctor` prints `ok    runner:review:claude-code` and exits 0 on a machine that has the `claude` command.
- the second prints `FAIL  runner:review:scion` and exits 1 on a machine without `scion`.
- **Not run:** a real ticket that mixes two runners end to end.

## Step 28e. Resume a quarantined ticket

**Goal:** after a person fixes a `quarantine/<ticket>` branch, the factory continues from it. It skips triage and the first agent run, and runs prepare, verify, review and the pull request again.

**Read:** `src/cli/commands/resume.ts`, `scripts/resume-ticket.ts`, `src/workflows/ticket-to-pr.ts` (`resumeFromBranch`). Decision: [ADR 0076](decisions/0076-resume-from-quarantine-branch.md).

```sh
npx vitest run src/cli/commands/resume.test.ts src/workflows/ticket-to-pr.test.ts
```

Then a real run with no network and no model. Make a bare repo as the remote, put a `check.js` that tests `greet('Ada')` on `main`, push a fixed `greet.js` to `quarantine/e2e-1`, write `ticket.json` with id `E2E-1`, and a `factory.env` with `AGENT_RUNNER=scripted`, `VERIFY_COMMANDS=node check.js` and `VCS_PROVIDER=none`:

```sh
npm run factory -- --file ./factory.env resume --ticket ./ticket.json
```

**Check it worked:**

- tests: 20 in the resume file pass, and the pipeline file passes.
- the real run exits 0 and prints `outcome: branch_pushed ai-factory/e2e-1`. The remote now has `ai-factory/e2e-1` holding the person's commit, and no worktree is left behind.
- `--from quarantine/nope` exits 1 with `branch quarantine/nope is not on the remote`.
- a branch whose code still fails exits 1 with `verification still failing after 3 attempt(s)`.
- `--from=--upload-pack=x` exits 2 with `is not a safe branch name`.
- **Not run:** a resume against a hosted remote with a pull request provider.

## Step 28f. Fault codes for every stop

**Goal:** every stop carries a stable code, a retry rule and one plain next step, in the event stream, on the outcome and in the `resume` Fix line. Decision: [ADR 0077](decisions/0077-fault-codes.md).

```sh
npx vitest run src/fault src/workflows/engine.test.ts src/workflows/ticket-to-pr.test.ts
```

**Check it worked:**

- tests: the fault file passes 17 tests, and the engine and pipeline files pass with the new field.
- **Not run:** a real gateway run that shows the fault in the monitor page.

## Step 28g. A ticket may ask for fewer attempts

**Goal:** a line `Max attempts: N` in a ticket lowers that ticket's attempts. It never raises them. Decision: [ADR 0078](decisions/0078-ticket-may-ask-for-fewer-attempts.md).

```sh
npx vitest run src/gateway/attempt-request.test.ts src/workflows/ticket-to-pr.test.ts
```

**Check it worked:**

- tests: the attempt-request file passes 15 tests.
- a ticket with `Max attempts: 1` and failing checks ends `quarantined` after 1 attempt. One with `Max attempts: 9` still stops at 3.
- **Not run:** a real tracker ticket carrying the line.

## Step 28h. A repeated delivery id with a different body is a conflict

**Goal:** the same delivery id with the same body is a `duplicate` (200). With a different body it is a `conflict` (409) and nothing is queued. Decision: [ADR 0079](decisions/0079-delivery-id-with-a-different-body-is-a-conflict.md).

```sh
npx vitest run src/ledger/delivery-ids.test.ts src/gateway/app.test.ts
```

**Check it worked:**

- tests: the delivery-id file passes 9 tests.
- a real HTTP run against a real SQLite file printed `202 queued`, `200 duplicate`, `409 conflict`, and `200 duplicate` for a row made by the old table format, with one ticket submitted in total.
- **Not run:** a real vendor sending a changed body.

## Step 28i. Chaos testing

**Goal:** break the model call, the webhook door and startup on purpose, and check that each says what is wrong in one plain line. Decision: [ADR 0080](decisions/0080-chaos-testing.md). Strategy: [chaos-testing.md](architecture/chaos-testing.md).

```sh
npx vitest run src/chaos src/lib
```

**Check it worked:**

- tests: the chaos folder and the lib folder pass, including 40 model cases, 12 outgoing-call helper cases, 12 webhook cases, 4 startup cases and 10 error-table cases.
- a mutation check: putting the old raw-error behaviour back made 1, 1, 2 and 4 tests fail in four separate trials, and restoring it made them pass again.
- a full 64 KB disk, run by hand in a user namespace, printed `could not start: SQLITE_FULL: ...` and exit 1.
- **Not run:** see the "Not tested" list in the strategy page.

## Step 28j. A Fix line is only good if following it works

**Goal:** every Fix line a person pastes must be run against the failing step it came from. The Monitor's token Fix line was wrong until a real run showed it.

```sh
npx vitest run src/ui/monitor-token.test.ts src/cli/fixes.test.ts
```

**Check it worked:**

- tests: the monitor-token file passes 5 tests. It starts a real gateway app and the real ui app on real ports.
- the same value on both sides lists the run (200). A different value in the ui gives 401 and a Fix line that says the two must hold the SAME `EVENTS_READ_TOKEN`.
- two mutation checks (old wording back, 401 passed through with no instruction) each made 1 test fail, and restoring them made all pass.
- audit by running: the `WEBHOOK_SECRET` Fix line made `config check` accept all 99 settings (exit 0). The `sed` Fix line for a secret in the env file removed it and `config check` then passed. The `npm run dev` Fix line for a stopped gateway failed on a fresh setup because `WEBHOOK_SECRET` is required, so it now starts with `config check`.
- **Not run:** the remaining Fix lines in `config set`, `config init`, `doctor` and `resume` were read, not run.

## Step 28k. Local stand-ins you can start again

**Goal:** a test that needs a model server, a git remote or a signed ticket should start the same committed kit every time (ADR 0082).

```sh
npm run standins
npx vitest run src/standins
```

**Check it worked:**

- the command printed an env file, a manifest and a model server address, and `config check` accepted the env file (99 settings).
- Ctrl+C removed the sandbox folder.
- `npx vitest run src/standins` passed 5 tests, including the real `openai-compatible` adapter calling the stand-in server.
- with the UI launcher, all 90 non-secret Setup rows were saved through a real browser and read back after a reload (86 values, 0 mismatches). Nine bad values were refused with nothing written. A tenth, `BASE_BRANCH=--evil`, was wrongly accepted, so it was fixed (ADR 0082 context, `config` rule and tests).
- **Not run:** the Doctor and Monitor screens with this kit, and any outside service with real values.

## Step 28l. Say what is wrong, then prove the Fix works

**Goal:** a wrong Node version, a missing repository folder and a bad Setup value each print one plain sentence, and the Fix in it works when followed.

```sh
npx vitest run src/lib src/cli ui
```

**Check it worked:**

- Node: with Node 18 first on the PATH, the source CLI, the built CLI and the built gateway each exited 1 and printed `the factory needs Node 22.12 or newer, but this is Node 18.19.1`. Before this, they crashed with exit 139 and no message. With Node 22 first, `config check` exited 0 and accepted all 99 settings.
- folder: `factory resume` with a missing `REPO_PATH` printed `the folder <path> does not exist, so git could not start there`, not `spawn git ENOENT`. Following its Fix (a real clone from the stand-in kit) moved it on to the correct next error, that the branch is not on the remote.
- Setup page, in a real browser: `PORT=abc` printed `PORT must be a number`, `MAX_ATTEMPTS=4000` printed `MAX_ATTEMPTS must be 3 or less`, and neither changed the file. Number rows show the allowed range read from the schema (`PORT` 1 to 65535). The three per-step runner rows are dropdowns.
- every example in a Fix line is accepted by the schema (one test checks all 90 non-secret settings).
- mutation checks: flipping the Node comparison made 9 of 10 tests fail; removing the folder check made 1 test fail. Restoring them made all pass.
- **Not run:** the Doctor and Monitor screens with the stand-in kit, and any outside service with real values.

## Step 28m. Test the Doctor and Monitor with a real gateway

**Goal:** the Doctor and the Monitor are tested in a real browser against a real gateway and a real signed ticket from the stand-in kit (Step 28k), not against a mocked gateway.

```sh
npm run standins
npx vitest run ui src/doctor
```

**Check it worked:**

- Doctor: with `REPO_PATH=/definitely/not/a/folder` it said "all required checks pass". It never checked the repository folder. The new `repository` check failed with the Fix `config set REPO_PATH=/full/path/to/your/clone`. Following it with a real clone from the kit made the check pass.
- Monitor: with a real gateway and a real ticket `MON-1` (signed, answered `202 queued`; a wrong signature got `401`), opening Monitor crashed the whole page to a blank screen with `e.map is not a function`. The page expected a list, and the gateway sends `{ "runs": [...] }`. After the fix the Monitor listed the run, showed `verify` failed with the fault code `VERIFY_FAILING`, and a second ticket `MON-3` sent while the page was open appeared without a reload (`succeeded`, 4 events).
- an error boundary now keeps the menu and shows the reason if a page crashes.
- the root test config skipped `ui/src`, so the page tests never ran in the gate. It now includes them (7 UI test files). Breaking `runsFromResponse` made all 11 of its tests fail; restoring it made them pass.
- full gate: `tsc`, script and UI type checks, `oxlint` exit 0; 122 test files, 1340 tests pass.
- the pages check: with `dist/ui` removed (as `npm run build` does), `factory ui` printed a normal link and a blank page. It now exits 2 with `the ui pages are not built: index.html, app.js, app.css not found`, and `Fix: npm run build:ui`. Following the Fix made it start.
- **Not run:** any outside service with real values; the light and dark theme (not built yet).

## Step 28n. The whole factory in one container

**Goal:** `factory demo`, `factory ui` and `factory resume` work inside the image, not only the gateway.

```sh
docker build -f Dockerfile.gateway -t factory-gw-test .
docker run --rm --entrypoint sh -e WEBHOOK_SECRET=<40 characters> factory-gw-test -c 'cd /app && node dist/cli/index.js demo'
```

**Check it worked:**

- before: the image had no `scripts/` folder, no built ui and no `tsx`, so `demo`, `resume` and `ui` failed. The ui page loaded blank.
- the build took 48 seconds and the image is 952 MB.
- as the unprivileged `node` user: `demo` printed `result: branch_pushed`; `ui` served `/`, `/app.js` and `/app.css` with 200; `resume` against a real quarantine branch on a local remote printed `outcome: branch_pushed ai-factory/r-1` and the branch appeared on the remote.
- the image now also holds `src/` and `tsx`, because the scripts run TypeScript directly. The runtime image needs no compiler toolchain (that stays in the builder stage).
- a container running as root wrote files into a mounted folder that the host user could not delete; clean those up from inside a container. Run the factory as the default `node` user and mount folders it can write.
- **Not run:** a hosted container service (Azure Container Apps), and any real model or code host.

## Step 28o. The guided Setup, the shell, help and brand

**Goal:** a developer who has never seen the factory sets it up one question at a time, and can always find help.

```sh
npm run build:ui
npm run standins            # a model, a git remote and an env file
npm run standins:ui -- <env file> 4806 <link file>
```

**What a new developer sees (ADR 0081):**

- Seven steps, one question each: Tickets, Repository, Checks, Agent, Models, Pull requests, Final check. Each shows only its own two to seven settings, says if it is required, and marks itself done or to do from the real env file. "All settings" opens the full 17-section table with search.
- A sidebar with the logo, three nav items with icons, and the gateway status. A top bar with a Ctrl K button, a `?` button and a light/dark switch.
- Ctrl K opens a command palette (a dialog with a search box and a list; arrows and Enter work). `?` opens help for the current screen. Esc closes both. `?` typed inside a search box does not open help.

**Check it worked (real browser, real gateway, real signed ticket):**

- steps and rows: step 1 shows 2 rows; the seven steps show 2, 3, 3, 3, 7, 2 and 0 rows. Settings from other steps never show.
- Back, Next, jumping from the progress list, "All settings" and back all worked. `PORT=abc` was refused with the reason and a Fix; `PORT=4811` saved.
- the new-developer loop: with no `WEBHOOK_SECRET` the final check failed with `WEBHOOK_SECRET: is required` and a Fix. Following the Fix and restarting made the check say "Everything is ready".
- Ctrl K opened the palette with 6 commands; typing `doctor` left 1; Enter went to Doctor; `zzzz` showed "No commands match".
- reload (F5) lost the page token and showed "missing or wrong ui token". The token is now kept for the tab (sessionStorage), and a reload works. The token is still removed from the address bar.
- Monitor showed squashed boxes. The Monitor stylesheet was not loaded and a class name clashed; both fixed. The run `ticket-to-pr:UI-1` shows `triage finished` with its payload.
- every setting through the page (real browser, 99 rows): 9 secret rows have no input box; 90 valid values saved; after a reload the page and the env file matched with 0 differences; clearing all 90 left the env file empty; 13 bad values were each refused with a reason and a Fix and nothing was written. A shared token Fix (`EVENTS_READ_TOKEN`) was followed in two separate shells: same value, and the Monitor then showed a real ticket live.
- phone width (390 px): the settings table made the page 522 px wide and the Doctor table 1716 px. Settings rows now stack as cards and the Doctor table scrolls inside its own box. No page scrolls sideways at 390 px.
- light theme: two contrast failures (4.13 to 1 and 3.91 to 1) were fixed; a test now reads the real colour file for both themes and needs 4.5 to 1.
- the repeatable version: `npm run build:ui && npm run ui:check` starts the stand-ins, a real gateway and the real ui, drives a headless Chrome through 16 checks (shell, wizard steps, a refused and a saved value, 17 sections and 99 rows, search, Ctrl K, `?`, Doctor, reload, theme, a real signed ticket in the Monitor, phone width) and exits 1 if any fail. It needs Chrome: set `CHROME_BIN`, or have a Playwright Chromium or a system Chrome. Breaking the wizard on purpose made 2 checks fail and exit 1; restoring it gave 16 of 16.
- **Not run:** a screen reader; Safari or Firefox.

## Step 28p. The Dashboard

**Goal:** see every ticket the gateway accepted, and what state each is in, without opening the database.

```sh
npm run factory -- config set JOB_LEDGER_ENABLED=true   # then restart the gateway
npm run factory -- ui                                    # open Dashboard in the side bar
```

**What it shows (ADR 0083):** a count for each state (Waiting, Running, Done, Failed, Needs a person) and a table of the newest jobs. Click a count to filter; click again to clear. A failed or parked job shows its error and what to do next. It refreshes every 10 seconds. It is read only.

**Check it worked (real gateway, real tickets, real browser):**

- three signed tickets showed as Done, with ages and their titles, newest first.
- a gateway whose verify command always fails, plus rows written through the ledger for a failed and a parked job: the tiles read 1 Waiting, 0 Running, 1 Done, 1 Failed, 1 Needs a person; filtering showed the error text and the next step for each.
- the ticket's own text (the payload) never reached the page.
- with the ledger off the page says "The job ledger is off, so there is no queue to show" and gives the command to turn it on; with `EVENTS_READ_TOKEN` missing it shows the shared-token Fix. Both were read in a real browser against a real gateway (not only the unit tests).
- `npm run ui:check` now has 17 checks and includes the Dashboard.
- **Not run:** a job stuck in Running (needs a long run); retry, cancel or delete buttons (not built; they need their own design).

## Step 28q. Scheduled gap scans

**Goal:** let the factory look for gaps by itself (for example tests that do not catch changes) and turn each gap into a ticket it can work. ADR 0084 has the design.

```sh
npm run factory -- config set SCAN_ADAPTERS=command
npm run factory -- config set 'SCAN_COMMAND=node scripts/my-scan.js'   # prints one JSON finding per line
npm run factory -- config set SCAN_SCHEDULE=testing=weekly
npm run factory -- scan run            # a dry run: shows the tickets it would make, sends none
npm run factory -- config set SCAN_ENABLED=true   # then restart the gateway
```

**The finding format.** One JSON object per line with `fingerprint`, `title`, `body`, `severity` (`low`, `medium`, `high`) and optional `file`. Anything else on a line is counted and ignored, so a progress message does not break a scan.

**Safety.** Scans are off by default. The first runs are dry runs. A cap (`SCAN_MAX_TICKETS_PER_RUN`, default 3) stops a noisy tool flooding the tracker; the rest wait for the next run. A gap that already has a ticket is not ticketed again for 90 days. A scan that crashes is recorded as failed and never blocks tickets from people.

**Checked for real (a real scanner script, the real `factory` command, a real browser):**

- dry run: 4 findings, 2 drafts, 1 held back, 0 files written.
- real run: 2 tickets written; the second run skipped those 2 and made the held-back one.
- a missing tool, a bad schedule and a missing command each stopped with a reason and a Fix. The schedule typo was caught only because the browser check ran it; the setting now refuses a bad schedule when it is typed.
- Doctor lists the schedule, the command, the dry-run state and the ticket project.
- the Setup page has a Scans step (1 row until the switch is on, then 7) and the Dashboard has a Scans table. `npm run ui:check` now has 19 checks.
- **The `stryker` scanner** reads Stryker's own JSON report. Set `SCAN_ADAPTERS=stryker`; the project's Stryker config must list the `json` reporter (it writes `reports/mutation/mutation.json`). Run for real on a small project with a deliberately weak test: Stryker 10.1.1 made 15 mutants, killed 13, 2 survived; the factory drafted 2 tickets, made 2, and the third run skipped both. Each ticket names the file and line, for example "Add a test that fails when a condition changes in total.js, line 2". Only survivors become findings; timeouts and no-coverage mutants do not.
- **Not run:** a real tracker (only the local file adapter), a large project, a scan over a long period, and Stryker with another test runner than vitest.

## Step 28r. A delivery check before the push

**Goal:** run one more team rule (a licence scan, a size limit, a policy tool) after the change is committed and before anything is pushed. ADR 0085.

```sh
npm run factory -- config set 'DELIVERY_CHECK_COMMANDS=node scripts/policy-check.js'
```

**What it does:** the commands run once in the worktree, with no gateway secrets. A failure does not call the agent again and does not use an attempt. The ticket goes to quarantine with the check output as the reason and the fault code `DELIVERY_CHECK_FAILED`. Nothing is pushed and no pull request is opened. With nothing to commit, the check is skipped.

**Checked for real (the real `factory resume` on a throwaway git repo with a local remote):**

- a passing check: the branch `ai-factory/dc-1` reached the remote.
- a failing check (prints "policy-scan: banned dependency found", exits 1): the remote had only `main` and `quarantine/dc-1`; the reason held the check output.
- the first failing run showed the stop as `UNCLASSIFIED`, so a fault code was added for it. That gap was found only by the real run.
- Doctor lists `delivery-check` and whether the program is on `PATH`.
- **Not run:** a check that needs the network, and a check after a pull request exists (idea 11 needs a hosted provider).

## Step 28s. Replay a run in the Monitor

**Goal:** step back through a finished run to see the graph at an earlier moment. ADR 0086.

```sh
npm run build:ui && npm run ui:check
```

**What it does:** the run page shows a Replay slider. Moving it redraws the steps as they were after that many events. "Back to live" restores the newest view.

**Checked for real (`npm run ui:check`, real Chrome, real gateway, one signed ticket):** the replay check moved the slider to an earlier position, saw fewer steps and a changed caption, then clicked Back to live and saw them return. Result: `20 of 20 checks passed`.

**A real failure found on the way:** the first run printed `19 of 20 checks passed`. The check sent the ticket "Say hello"; the keyword triage routed it to `skip`, so the run had one step and the check could not see three. The product was right; the check's ticket was wrong. It now sends "Fix typo in README".

## Step 28t. Repairs keep the first edit's session

**Goal:** let a repair continue the conversation of the first edit instead of starting cold. ADR 0087.

```sh
npm run factory -- config set AGENT_RUNNER=claude-code
npm run factory -- config set AGENT_REUSE_SESSION=true
```

**What it does:** the first edit starts a named session; each repair resumes it. Reviewers never join it. Other runners are refused with a message naming the setting.

**Checked for real (the installed `claude` CLI, no factory in between):**

- `claude -p "Remember the word PINEAPPLE..." --session-id <uuid>` answered `ok`.
- `claude -p "What word did I ask you to remember?" --resume <uuid>` answered `PINEAPPLE`.
- The same question with no `--resume` answered `NONE`.
- A session id that is not a UUID is refused by the CLI: `Invalid session ID. Must be a valid UUID.`

**Mutation checks:** making repairs ignore the session failed 1 test; removing the runner check failed 2 tests; both restored.

**Not run:** a whole ticket through the gateway with a live model. The factory-to-CLI wiring is covered by unit tests of the arguments only.

## Step 28u. Stop a live run

**Goal:** end one run early without killing the gateway. ADR 0088.

```sh
curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: ann" -H "content-type: application/json" -d '{"mode":"force"}' "http://localhost:3000/control/runs/<run id>/stop"
```

**Checked for real (the real gateway on a spare port, a real signed ticket, a slow fake agent run through the `claude-code` runner so it could be stopped):**

- wrong token: `401`. The events read token: `401`. No handle: `400`. Mode `kill`: `400`. The run was still `running` and the agent process was alive after all four.
- `force`: `202`. The run closed as `cancelled` with `step.failed ... cause cancelled` and `run.finished ... stoppedBy ann`. The agent process was gone (`No such process`). The branch `quarantine/stop-1` appeared on the remote. The job showed `quarantined`.
- a second stop on the ended run: `404`.
- `drain` (agent sleeping 8 s): `202`, then a second `drain` by another person: `already_requested`. The agent finished its work, the run stopped before `verify`, and the closing event named the first person. The commit message on `quarantine/stop-2` read `wip(STOP-2): stopped by a person at verify` and it held the finished file.

**Mutation checks:** token check off, handle check off, the drain check off and force that never aborts each failed 2, 2, 1 and 3 tests; all restored.

**Not run:** stopping a run while a real model is working, and a stop during `factory resume`.

## Step 28v. Read a pull request and answer its failures

**Goal:** after a pull request opens, read its checks and reviews, and repair what failed. ADR 0089.

```sh
npm run factory -- pr status --pr https://github.com/OWNER/REPO/pull/42
npm run factory -- pr fix --ticket ./ticket.json --pr 42
```

**Checked for real:**

- `pr status` against a real public open pull request with failing checks printed 11 checks, 3 `failed`, `review: review_required` and `3 check(s) failed: build (ubuntu-latest), build (windows-latest), build (macos-latest); a review is still needed.` A real merged pull request printed `The pull request is merged.`
- A bad reference (`--web`) was refused before `gh` ran. `VCS_PROVIDER=none` answered `needs VCS_PROVIDER=github` with its Fix.
- The repair half ran on a throwaway git repo with a local remote: a branch `ai-factory/pr-1` held a broken check. With feedback set, the resume ran one repair, verify passed, and one new commit reached the same remote branch. The outcome named pull request `42`. No second branch or pull request appeared.
- The first try of that run was rejected by the review gate because my scripted fix was identical to `main` (no diff). That was my fixture, not the product.

**Mutation checks:** feedback ignored, a second pull request opened, a merged pull request still repaired, and an unsafe reference allowed each failed 1 test; all restored.

**Not run:** `pr fix` through GitHub itself (no pull request of ours exists to update), and Azure Repos.

## Step 28w. Fixes in a popup, and the Save button

**Goal:** tell a person what went wrong and how to fix it, with a command they can copy. ADR 0090.

```sh
npm run build:ui && UI_CHECK_SHOTS=./shots npm run ui:check
```

**Checked for real (real Chrome, real gateway, saved screenshots that I opened):**

- Doctor, failed `repository` row: the message, "Two ways to fix this: run the first command, or let the factory clone it. Press (i) to read the steps and copy either.", and a round (i) button.
- The popup: title, "What went wrong", three numbered steps, two command boxes each with Copy, and Close. It sat fully inside the window.
- Copy: the test replaced the clipboard and pressed Copy; what it received equalled the command, and the button read `Copied`.
- Setup, `PORT`: the input and Save are on one line with a gap of at least 8 px.
- The first screenshots were taken in a small window and the first sentence was generic ("run one command"), which a person could not act on. I widened the window and made the sentence use the Fix line's own note.

`npm run ui:check` now has 22 checks. Result: `22 of 22 checks passed`.

**Not checked:** a screen reader, and the popup on the Monitor and Dashboard banners (they use the same component; only the Doctor popup was opened).

## Step 28x. The factory works on itself by default

**Goal:** a fresh checkout has a repository to work on: itself. ADR 0091.

```sh
npm run factory -- config set REPO_PATH=/path/to/another/repo   # only to work on something else
```

**Checked for real:**

- With `REPO_PATH` unset, `loadConfig` returned `/home/you/ai-software-factory`, both from the source (`tsx`) and from the built `dist/` (run from the repo and from `/tmp`). A blank `REPO_PATH=` first failed with `Invalid configuration`; it now means "unset" because people copy `.env.example`.
- A real ticket run against a throwaway clone of the factory, with no `REPO_PATH` set and a scripted agent: `branch_pushed` on `ai-factory/self-1`, one commit adding `docs/self-improvement-note.md`, pushed to a throwaway bare remote. The clone's own `main` was left on `main` with no changes. The clone's `origin` was first re-pointed at that bare remote, because a clone made with `--local` points at my real repo.
- My real checkout showed the same 5 changed files before and after.
- `ui:check` first failed three checks. The Doctor no longer fails on a fresh checkout, so the popup test had nothing to open; it now sets a missing `REPO_PATH` on purpose. The wizard walk expected a `Skip` button on a step that is now optional; it now accepts Skip or Next.

**Not run:** a model editing the factory's own code. The run used the scripted agent.

## Step 28y. A Docs screen in the UI

**Goal:** read these docs inside `factory ui`, with search. ADR 0092.

```sh
npm run build:ui && npm run factory -- ui
```

Open the link, then press **Docs** in the sidebar, or press Ctrl+K and type `docs`.

**Checked for real (real Chrome, the real `docs/` folder, saved screenshots that I opened):**

- The page list showed more than 20 pages in sections; the start page drew with headings, a numbered list and no raw `#` marks; no `<script>` element existed in the article.
- Search for `quarantine` showed results with titles and one-line snippets; choosing a result opened the page and cleared the search box. A link between two pages changed the article; every other link was either `#/docs` or an `https` link set to open in a new tab.
- The first screenshots showed two problems I fixed: page titles for files that start at `###` fell back to the file name, and snippets showed raw marks (`**`, backticks, `~~`). Both are now plain text and covered by tests.
- Path checks (unit and route tests): `../secret.md`, an absolute path, a leading dash, a backslash and a symbolic link to a file outside `docs/` are all refused, and the route without the ui token answers 401.

`npm run ui:check` now has 24 checks. Result: `24 of 24 checks passed`.

**Diagrams:** added after you reported they showed as code. All four pages with a diagram now draw (see ADR 0092). The first two versions of the check said PASS while the picture was an error box and then black shapes, so the check now needs readable text and real size, and I open the screenshot every time.

**Not checked:** the light theme for diagrams, and the screen inside the container image (it has no `docs/`).

## Step 28z. Start the gateway from the UI

**Goal:** press Start on the Dashboard instead of using a second terminal. ADR 0093.

```sh
export WEBHOOK_SECRET=...   # set in the shell that starts the UI, never typed into the page
npm run build:ui && npm run factory -- ui
```

**Checked for real (the real UI process, the real gateway, real ports):**

- Start with no secret anywhere answered 422 with the shell Fix, and nothing listened on the port. An unknown service answered 404. A write with no `Origin` answered 403.
- With the secret in the UI's shell: Start gave a running gateway answering `/healthz` 200; a second Start answered 409; the child had `WEBHOOK_SECRET` but not an unrelated shell token that I had set.
- Stop, Restart, an outside `kill -9` of the group (shown as Ended unexpectedly, signal SIGKILL), and Start again all worked.
- Two bugs found and fixed: Stop left the real server running (only the `tsx` wrapper ended), and `SIGTERM`, `SIGINT` and `SIGHUP` on the UI left the gateway running. After the fixes all three signals closed the gateway port with no leftover process.
- `npm run ui:check` is now 25 checks and 25 pass. The saved screenshots (stopped, then running with a log) were opened and read.

**Not checked:** the Fix popup for the missing-secret case in the browser (only the route answer is tested), killing the UI with `SIGKILL`, and Windows.

## Step 28aa. Real run, real model: what held and what shipped

**Goal:** prove the gateway works with a real model, and that a held ticket is not shown as delivered. ADRs 0094 and 0095.

```sh
# the key lives in a git-ignored .env, never in a tracked file
curl -X POST localhost:3000/sources/generic-json -H 'content-type: application/json' \
  -H "x-factory-signature-256: sha256=$SIG" -d "$BODY"   # see docs/architecture/generic-json-format.md
```

**Checked for real (real gateway, real model, a throwaway clone and remote):**

- A signed ticket became a pushed branch with a one-line diff, and the full suite passed on that branch.
- With a planted type error on `main`, the ticket was held in about 60 seconds and no agent ran.
- A bad edit (an unrequested test) was rejected four times and held. The ledger said `held (REVIEW_REJECTED) ... kept on quarantine/...`.
- Bugs this found and fixed: the Anthropic adapter sent `temperature` to models that refuse it; ticket ids with a colon crashed the branch name; the gateway ignored `factory.env`; triage skipped README tickets; held tickets showed as DONE.

**Not checked:** a hosted pull request, other models, and a repo with a flaky test.

## Step 28ab. The Pipeline view

**Goal:** see the factory steps and switch the optional ones from the UI. ADR 0096.

```sh
npm run build:ui && npm run factory -- ui     # then press Pipeline in the sidebar
```

**Checked for real (real Chrome, saved screenshots that I opened):**

- Nine boxes in order. Five are locked on. Baseline check has a switch, Change risk a choice, Prepare and Delivery check a link to Setup.
- A click on the switch wrote `BASELINE_CHECK=false` to the settings file. A second click wrote `true`. `npm run ui:check` is 28 of 28.
- The first two screenshots were not usable: the text was tiny and a box was cut off, then the switch was a long bar. Both were fixed and re-checked by eye.

**Not checked:** the light theme, a phone width, and the gateway picking up a change without a restart.

## Step 29. The factory setup CLI

**Goal:** set up and check the gateway with one command, for a person or a coding agent. It never reads, prints or writes a secret value.

**Read:** `src/cli/`, [agent-setup.md](agent-setup.md), `.agents/skills/factory-setup/SKILL.md`. Decision: [ADR 0070](decisions/0070-setup-cli.md).

Run these in a shell **without** the step 6 exports (open a new one), from the repo root:

```sh
npx vitest run src/cli
npm run factory -- help
npm run factory -- demo
npm run factory -- config schema --json
npm run factory -- config init --runner scripted --vcs none --set AGENT_RUNNER_SCRIPT_DIR=./data/attempts
npm run factory -- config init --runner scripted
npm run factory -- config set LOG_LEVEL=warn
npm run factory -- config unset LOG_LEVEL
npm run factory -- config set WEBHOOK_SECRET=anything
npm run factory -- config check
export WEBHOOK_SECRET="$(openssl rand -hex 32)"
npm run factory -- config check
npm run factory -- config show
mkdir -p data/attempts
npm run factory -- doctor
npm run factory -- bogus
```

**Check it worked:**

- tests: `Tests 61 passed (61)`.
- `help`: exit 0, lists `doctor`, `config show|check|schema|init|set|unset`, `demo`, `ui [--port N]`, `help`.
- `demo`: exit 0, ends with three `git -C …` and `ls …` lines that show the result.
- `config schema --json`: exit 0; the object has `command, exitCode, data, problems`, and `data.settings` has 90 entries with `name, group, type, description, secret, required, default, allowed`.
- first `config init`: exit 0, `wrote …/factory.env`, and secret names listed as placeholders only. Second: exit 1, `already exists`.
- `config set` / `unset`: exit 0, `set LOG_LEVEL=warn in …` and `removed LOG_LEVEL from …`.
- `config set WEBHOOK_SECRET=…`: exit 1, `WEBHOOK_SECRET is a secret, so the factory never writes or shows it`.
- first `config check`: exit 1, `FAIL WEBHOOK_SECRET: is required` with a `Fix:` line. Second: exit 0, `ok: loadConfig accepted all 89 settings`.
- `config show`: the secret row reads `WEBHOOK_SECRET  set  shell`, never the value.
- `doctor`: exit 0, `ok    runner:scripted  script dir ./data/attempts`. Before the `mkdir` it exited 1 with `FAIL  runner:scripted  AGENT_RUNNER_SCRIPT_DIR is unset or missing`.
- `bogus`: exit 2, `FAIL unknown command "bogus"`.

`factory.env` and `data/` are ignored by git. Delete both when you are done. (Since ADR 0122 the CLI writes `.env` instead; see Step 32a.)

## Step 29a. The local setup page

**Goal:** do the setup and the doctor in a browser, and watch a run as a graph. The page listens on this machine only.

**Read:** `src/ui/server.ts`, `ui/src/`, `scripts/build-ui.mjs`. Decision: [ADR 0071](decisions/0071-local-setup-ui.md).

Run these from the repo root, in a shell **without** the step 6 exports:

```sh
npx vitest run src/cli/commands/ui.test.ts
npm run typecheck:ui
npm run build:ui
npm run factory -- ui --port 4791
```

**Check it worked:**

- tests: 4 pass. `typecheck:ui` exits 0. `build:ui` prints `ui bundle written to dist/ui`, and `dist/ui` holds `index.html`, `app.js` and `app.css`.
- `ui` prints `Open this link in your browser`, then a link `http://127.0.0.1:4791/#t=` followed by 64 hex characters, then the gateway address and `Press Ctrl+C to stop.`
- Open the link. The address bar drops the `#t=…` part. **Setup** lists the settings in groups, and `WEBHOOK_SECRET` shows `not set`. **Doctor** lists the same checks as `factory doctor`.
- **Monitor**, with `EVENTS_READ_TOKEN` not set: it shows `EVENTS_READ_TOKEN is not set in the shell that started the ui` and a Fix line. With the token set and a gateway running it should list runs; **this part has not been run yet**.
- `curl -s -o /dev/null -w "%{http_code}" localhost:4791/api/settings` with no token prints `401`.

Press Ctrl+C to stop the page.

## Step 29b. Choose who the commits are from

**Goal:** make the factory's commits carry your own bot name and email instead of the default.

**Read:** `src/vcs/git-workspace.ts`, `src/config/env.ts`. Decision: [ADR 0102](decisions/0102-commit-author-identity.md).

```sh
npx vitest run src/vcs/git-workspace.test.ts
npm run factory -- config set COMMIT_AUTHOR_EMAIL=--evil
```

**Check it worked:**

- tests: 5 pass. One of them reads the last commit back and finds the configured name and email.
- `config set` prints `FAIL COMMIT_AUTHOR_EMAIL must look like name@example.com` and a Fix line, and writes nothing.

## Step 30. Build and run the container

**Goal:** the same gateway in a small image that runs as a non-root user, with every tool the default runner needs.

The image is multi-stage: compilers exist only in the builder stage. It runs behind `tini` (a tiny init process that forwards signals). Agents run as child processes inside the gateway container; no Docker socket is mounted.

**Read:** `Dockerfile.gateway`, `docker-compose.yml`, `.dockerignore`. Decisions: [ADR 0018](decisions/0018-container-runtime-topology.md), [ADR 0064](decisions/0064-supply-chain-pinning-and-runtime-files.md).

```sh
docker compose config -q; echo $?
docker compose --profile local-models config --services
docker build -q -f Dockerfile.gateway -t asf-buildthis:tmp .
docker run --rm asf-buildthis:tmp npm run doctor
cid=$(docker run -d --rm -e WEBHOOK_SECRET="$(openssl rand -hex 32)" -p 3918:3000 asf-buildthis:tmp)
sleep 5; curl -s localhost:3918/healthz; docker exec "$cid" id -un
docker stop "$cid"; docker image rm asf-buildthis:tmp
```

**Check it worked:** `compose config` exits 0, and the profile lists `ollama` and `gateway`. The build exits 0 (about 50 seconds here, with a warm cache). The doctor inside the image exits 0 with `ok    runner:codex  codex-cli 0.163.0` and `ok    sqlite-fts5`. `healthz` returns `{"status":"ok"}`, and `id -un` prints `node`.

`docker compose up --build -d` and the Ollama model pull were **not run here**: they start long-lived services and download several GB of models. The `scion` runner inside a container was **not run here**: it is not installed in the image (see ADR 0018).

## Step 31. The Azure option

**Goal:** a checked template for Azure Container Apps, with Key Vault secrets, a managed identity and a file share for SQLite.

**Read:** `infra/main.bicep`, `infra/main.bicepparam`, `.github/workflows/deploy.yml`, [runbooks/deploy-to-azure.md](runbooks/deploy-to-azure.md). Decision: [ADR 0005](decisions/0005-azure-container-apps-hosting.md).

```sh
az bicep build -f infra/main.bicep --stdout > /dev/null; echo $?
az bicep build-params -f infra/main.bicepparam --stdout > /dev/null; echo $?
```

**Check it worked:** both print `0`. The only other output was a notice that a newer Bicep release exists.

The deploy itself is **not run here**: it needs `az login` and creates paid cloud resources. The full sequence (`az group create`, `az deployment group what-if` and `create` with `deployApp=false`, Key Vault secrets, `az acr build`, then the app deploy) is in the runbook. On a real deploy, `curl https://<gatewayUrl>/readyz` should return `{"status":"ready"}`.

## Step 32. Clean up

**Goal:** leave nothing behind.

```sh
# stop the gateway in the second shell with Ctrl+C
rm -rf "$W"
rm -rf data   # keep .env if you want your settings; an old factory.env can go too
unset WEBHOOK_SECRET EVENTS_READ_TOKEN GATE_APPROVE_TOKEN
```

The `sample:*` scripts and `factory demo` leave their own `factory-*` folders in `$TMPDIR`; each one prints its `temp folder:`. Delete those too.

**Check it worked:** `ls "$W"` fails with `No such file or directory`, and `git status --short` in the repo prints nothing.

## Step 32a. One settings file (ADR 0122)

**Goal:** see that the factory reads only `.env`, and that an old `factory.env` is reported, not silently used.

```sh
cp .env /tmp/env-check.env.bak                 # keep your own file safe first
echo 'SCAN_ENABLED=true' > factory.env
npm run factory -- config check
```

**Check it worked (observed 30 Oct 2026):** `config check` exits 1 with `FAIL .../factory.env is no longer read: the factory uses one settings file, .../.env` and a `Fix:` line that appends it to `.env`, runs `chmod 600` and removes it. A `.env` that others can read gives `FAIL .../.env can be read by other users on this machine, and it may hold secrets` with `Fix: chmod 600 .../.env`. After the Fix, `config check` printed `ok: loadConfig accepted all 128 settings` and exited 0. `npm start` with a left-over `factory.env` still starts and logs `factory.env is no longer read: its settings belong in .env`.

## What is not proven

These were never run live. Unit tests and offline samples cover the code, but a passing unit test is not a live test.

- **Live vendor webhooks.** No real tracker, alerting or issue service sent a delivery. All signed requests above were made by hand with `openssl`.
- **Real agent CLI runs.** No coding CLI edited code on a live model. Every run used the `scripted` runner. The doctor only proved `codex --version` works.
- **A live model.** No model server ran, so the defect diagnosis, lesson writing by a model, and review by a model did not run live (step 14 stopped at `HTTP 404`).
- **Idle timeout.** `AGENT_IDLE_TIMEOUT_MS` was never seen to stop a hung agent.
- **Cost totals.** Only a zero-cost run was recorded. No real usage or price was ever totalled.
- **Circuit breaker.** No breaker tripped against a real failing provider.
- **Job ledger recovery.** No crash and restart was run; rows were only seen ending `done`.
- **Gate resume inside the gateway.** The resume after a confirmed gate ran only in `sample:defect`, not through the running gateway.
- **Risk scoring in the gateway.** Risk capture is wired in and a scan reached the first gate live. Scoring and the second gate ran only in the sample, because the local model was not pulled.
- **docker compose up and Ollama.** Not started; models not pulled.
- **Scion in a container.** Not installed in the image; never run.
- **Azure deploy.** Templates compile; nothing was deployed.
- **CI on GitHub.** The workflow files were read, not run. The same commands ran locally in step 28.
- **Pull requests.** Only `VCS_PROVIDER=none` ran. The `github` and `azure_devops` PR paths were not run.
