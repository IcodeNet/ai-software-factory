# Architecture overview

The gateway is one Node.js process. It takes work from a webhook, a source adapter or a scan request. It then stops early, opens a verified pull request, waits at a human gate, or keeps failed work on a quarantine branch for a human.

## The whole system

```mermaid
flowchart TD
  subgraph intake["Intake: src/gateway/app.ts, src/gateway/webhook.ts, src/ledger/"]
    T["POST /webhooks/jira-or-ado<br/>ticket webhook"]
    SRC["POST /sources/:id<br/>src/adapters/source/"]
    CHK["Checks: HMAC signature or token,<br/>body size, ticket template,<br/>delivery id, max age, rate limit"]
    T --> CHK
    SRC --> CHK
  end
  SCAN["POST /risk/scans<br/>src/gateway/edges.ts"]

  CHK -- "202 queued" --> JQ["JobQueue<br/>src/gateway/job-queue.ts"]
  SCAN --> JQ
  JQ <--> LED[("job_ledger<br/>src/ledger/job-ledger.ts")]

  JQ -- "ticket webhook" --> TTP
  JQ -- "WorkEvent" --> DSP["dispatch()<br/>src/router/dispatcher.ts"]
  DSP <--> DED[("event_fingerprints<br/>src/dedupe/sqlite-dedupe.ts")]
  DSP -- "routing rules<br/>src/router/rules.ts" --> CAT["WorkflowCatalog + runWorkflow()<br/>src/workflows/engine.ts"]
  DSP -- "fallback rule" --> LOG["log-only"]

  CAT --> TTP["ticket-to-pr<br/>src/workflows/ticket-to-pr.ts"]
  CAT --> DEF["defect-responder<br/>src/workflows/defect-responder.ts"]
  CAT --> RISK["risk-capture<br/>src/workflows/risk-capture.ts"]

  subgraph ticket["ticket-to-pr steps"]
    TR{"triage<br/>src/gateway/triage.ts<br/>decision port"}
    RC["recall<br/>top 2 lessons"]
    IM["implement<br/>git worktree + agent run"]
    VF{"verify<br/>src/gateway/verify.ts"}
    HL["heal<br/>classify failure, repair agent"]
    RV{"review gate<br/>src/gateway/review.ts<br/>or agent-review.ts"}
    DP["dispatch<br/>src/vcs/"]
    TR -- "skip" --> STOP["ignored: no code tokens spent"]
    TR -- "low or high tier" --> RC --> IM --> VF
    VF -- "fail" --> HL
    HL -- "attempt < 3" --> VF
    VF -- "pass" --> RV
    RV -- "reject, attempt < 3" --> VF
    RV -- "approve" --> DP
  end
  TTP --> TR

  IM --> AG["Agent runner: codex, claude-code, scion, hermes, scripted<br/>src/adapters/agent/runners.ts"]
  AG --- PG["Persona guard, when PERSONAS_DIR is set<br/>src/adapters/agent/persona-guard.ts, personas/*.md"]

  DP -- "VCS_PROVIDER=none" --> BR["branch ai-factory/&lt;ticket&gt;"]
  DP -- "github or azure_devops" --> PR["pull request<br/>src/vcs/pull-request.ts"]
  HL -- "3 failures, unfixable or no progress" --> QB["quarantine/&lt;ticket&gt; branch"]
  HK["Pipeline hooks<br/>src/hooks/runner.ts"] -. "a block also quarantines" .-> QB

  DEF -- "fix-approval gate" --> GATE
  RISK -- "signal-review and ticket-review gates" --> GATE
  GATE[("Human gates<br/>src/gate/sqlite-gate-store.ts<br/>GET and POST /gates")] -- "named human confirms" --> RES["resumeFromGate()<br/>src/gate/resume.ts"]
  RES --> CAT

  CAT -. "run events" .-> EV[("run_events<br/>src/events/sqlite-event-log.ts")]
  EV --> SSE["GET /events, /runs<br/>src/events/http.ts"]
  CAT -. "token use" .-> COST[("run_costs<br/>src/cost/")]

  MEM[("episodes + episodes_fts<br/>src/memory/sqlite-store.ts")] -- "BM25 recall" --> RC
  RV -- "approved after a heal" --> REF["Reflector: distil a lesson<br/>src/memory/reflector.ts"]
  REF -- "safety scan, then store" --> MEM
```

Dotted lines are side records, or a hook stopping a run. A side record never changes the result of a run.

## How a ticket moves

1. `app.ts` checks the signature and the body size, and parses the payload with `webhook.ts`. With `TICKET_TEMPLATE_DIR` set, it also checks the ticket against a template. It replies `202` and hands the ticket to `JobQueue`.
2. `JobQueue` runs one job at a time and drops a job whose ticket is already queued. With `JOB_LEDGER_ENABLED=true`, it writes the job to SQLite before the reply, so the job survives a restart.
3. `ticket-to-pr` runs on the workflow engine. Its `triage` step asks the decision port two questions: does this need code, and which tier (`low`, `high` or `skip`)? A `skip` ends the run with status `ignored`.
4. The `recall` step finds up to 2 lessons. The `implement` step creates the worktree and runs the first agent on the tier triage picked.
5. The `verify` step runs the verify, heal and review loop in `src/gateway/engine.ts`. Each attempt runs the verify commands once.
   - A failure is classified as `low_fix`, `high_fix` or `unfixable`. `unfixable` stops the loop. Otherwise one repair agent runs, unless this was the last attempt.
   - With `HEAL_STOP_ON_NO_PROGRESS=true`, two failures in a row with the same fingerprint (a short hash of the error) also stop the loop.
   - A pass goes to the review gate. A rejection sends one refinement to the `high` tier, unless this was the last attempt.
   - An approval ends the loop. If an earlier attempt failed, the reflector stores a lesson.
6. The `dispatch` step commits and pushes `ai-factory/<ticket>`. With a VCS provider set, it also opens a PR. On failure, the work is committed and pushed to `quarantine/<ticket>`.
7. The worktree is always removed at the end, even after an error.

Events from `POST /sources/:id` and scan requests go through `dispatch()` instead. Routing rules pick the workflow. By default, tickets go to `ticket-to-pr` and everything else is only logged. See [pluggable-edges.md](pluggable-edges.md) and [workflows.md](workflows.md).

## Limits that matter

- **Attempts are capped at 3** in code (`MAX_ATTEMPTS_CAP` in `src/gateway/engine.ts`, `MAX_STEP_ATTEMPTS` in `src/workflows/engine.ts`), whatever the config says.
- **One replica.** The queue lives in memory, and SQLite on Azure Files allows one writer. Without the job ledger, a restart loses queued tickets (not the running one, which gets `SHUTDOWN_TIMEOUT_MS` to finish), and the sender must redeliver.
- **With the default `keyword` decision adapter**, triage, repair routing and review use rules. PRs it approves say a human must review them in full.
- **Personas are enforced only when `PERSONAS_DIR` is set.** Without it, the agent runner is not wrapped by the persona guard.
- **AST context injection** (Tree-sitter / Repomix), shown in `soul.md` step 4, is not built yet.

## Design pages

Each page states its own implementation status: [workflows.md](workflows.md), [pluggable-edges.md](pluggable-edges.md), [personas.md](personas.md), [human-gates.md](human-gates.md), [hooks.md](hooks.md), [risk-capture.md](risk-capture.md), [data-model.md](data-model.md) and [components.md](components.md).
