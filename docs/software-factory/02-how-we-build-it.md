# 2. How we build it

## The loop

```mermaid
flowchart LR
  S["Sources<br/>tracker webhook, alert, form, drop folder"] --> I["Intake<br/>signature, template, delivery id, rate limit"]
  I --> Q["Job queue + ledger"]
  Q --> R["Router<br/>rules, dedupe"]
  R --> W["Workflow<br/>ticket-to-pr, defect-responder, risk-capture"]
  W --> A["Agent in its own worktree<br/>fenced by its persona"]
  A --> V{"Verify, heal, review"}
  V -- pass --> P["Branch or pull request"]
  V -- cannot finish --> X["quarantine/&lt;ticket&gt; branch"]
  W -. pauses at .-> G["Human gate"]
  V -- healed --> L["Lesson stored"] -. recalled .-> W
```

One ticket, step by step: the signature is checked and the ticket queued; triage decides whether it needs code and which model tier; the two best past lessons are recalled; a git worktree is made on `ai-factory/<ticket>`; your checks run once on the untouched branch (a red repository stops here); the agent edits; your checks run again; a failure is classified and repaired, at most three tries; a review scores the diff against the acceptance criteria; a healed run becomes a one-line lesson; the branch is pushed and, if you chose a code host, a pull request opened. Full detail: [the ticket pipeline](../guide/ticket-pipeline.md) and [architecture overview](../architecture/overview.md).

## The building blocks

| Block | What it is | Where |
|---|---|---|
| Gateway | The one server that runs all the time: intake, queue, workflows, delivery | `src/gateway/` |
| Ports and adapters | Every outside service sits behind a small interface with swappable implementations: decision, model, agent runner, code host, sources, tickets, notices | `src/ports/`, `src/adapters/` |
| Workflow engine | Runs steps in order, at most three attempts per step, pauses at gates | `src/workflows/` |
| Personas | Role files for each agent (coder, reviewer, verifier, improver…), enforced in code: allowed tools and files | `personas/`, `src/personas/` |
| Human gates | Saved pause points a named person confirms | `src/gate/` |
| Lessons | Past fixes stored in SQLite with full-text search and recalled into later prompts | `src/memory/`, `src/retrieval/` |
| Events and ledger | Every run step and job state, with secrets masked first | `src/events/`, `src/ledger/` |
| Console | Local pages to set up, watch, check and cost the factory | `ui/`, `src/ui/` |

## The safety layers

1. **Signed intake.** Each webhook is checked with the signature or token its sender documents.
2. **Baseline check.** If your checks already fail, no agent starts.
3. **Fenced agents.** The agent gets no gateway secrets, works in its own worktree, and a change outside its persona's allowed paths is refused.
4. **Your tests and build.** They must pass after the change.
5. **Review gate.** A score, or a panel of reviewer agents, must approve the diff. A different agent can review the first. With the default rule-based decision adapter, review only blocks empty diffs and obvious secrets, and the pull request says a person must review it in full.
6. **A person decides.** The factory never merges. Risky steps wait at a human gate. Failed work stays on a quarantine branch.

## Design choices

- **Free and local by default.** Plain rules or a small local model handle routine steps; the stronger model runs only when a step needs it. Hosted and paid services are optional adapters.
- **Vendor neutral.** Vendor names appear only as adapter ids, so you can change model host, agent or code host without code changes.
- **Event-driven.** Work starts when an event arrives, not on a timer (scheduled scans are the exception you switch on).
- **Additive storage.** Database changes only add tables or columns, so old files keep opening.

## Where it is going

The factory is being brought level with the best software factory platforms while keeping the safety layers above. In order:

1. **Factory as code:** one versioned definition file for the repositories, workflows, agents, automations and limits, changed by pull request. `factory.json` has a schema, an example and `npm run factory -- definition validate`, and the gateway reads it at startup when `FACTORY_DEFINITION` names it, under the shell and `.env` ([factory-definition.md](../architecture/factory-definition.md)).
2. **Stages as data:** workflows as a stage graph with checkpoints, including a plan or spec stage with a person. Version 1 is built and accepted in [ADR 0130](../decisions/0130-stages-as-data.md): one optional plan stage with a plan gate a person answers. The general blueprint (a stage list in data) is its phase 2.
3. **Measurement:** run-level scorers (rule checks built and off by default: `SCORERS_ENABLED` grades each finished run, and the pass rates show in `GET /metrics/summary`, the Dashboard and `factory bench`, [ADR 0138](../decisions/0138-run-level-scorers.md); model judges are next), autonomy and cycle-time figures (autonomy, interventions, time per step and the costliest runs built: `GET /metrics/summary` and the Dashboard's Last 30 days panel, [ADR 0134](../decisions/0134-autonomy-interventions-and-step-times.md)), and benchmarks that compare setups on the same tickets (offline part built: `npm run factory -- bench` runs the golden tickets under the defaults and each `factory.json` or settings overlay, [ADR 0136](../decisions/0136-benchmarks.md); comparing models and agents needs live runs and is next).
4. **Self-improvement:** repeated failures turn into proposed pull requests against the factory's own definition. Part 1 built: `npm run factory -- improve propose` groups failed and held runs by fault code, shows the runs as evidence, and with `--open-pr` opens one pull request that changes only `factory.json` and is never merged by the factory ([ADR 0135](../decisions/0135-improvement-proposals-against-the-definition.md), [guide](../guide/improvement-proposals.md)). Part 2a built: the same report can run on a timer inside the gateway, off by default (`IMPROVE_PROPOSE_HOURS`), sending a notice or, with `IMPROVE_PROPOSE_OPEN_PR=true`, opening the pull request. Part 2b built: a model can suggest a known cause for failures with none (`UNCLASSIFIED`), off by default (`IMPROVE_CLASSIFY_MAX_RUNS`, the most runs sent per report); its labels are suggestions in the report, and with `IMPROVE_CLASSIFY_OPEN_PR=true` a label for a cause with a rule (today the agent time limit) may count towards a pull request, marked as the model's, for a person to review. Proposals that add a fixed, reviewed lesson line to a persona, give a person longer to answer the plan gate, or switch the plan stage on are built, off by default (`IMPROVE_PROPOSE_TARGETS`), with a before-and-after section in the report ([ADR 0147](../decisions/0147-improvement-proposals-for-personas-and-workflows.md)).
5. **Back office:** one "waiting on you" inbox (read-only part built: `GET /inbox` and the Dashboard panel, [ADR 0132](../decisions/0132-waiting-on-you-inbox.md); HQ's approval queue reading it is next; a read-only MCP server lets a chat app or agent read it too, [ADR 0133](../decisions/0133-read-only-factory-mcp-server.md)), autonomy and cost-per-PR cards (built, ADR 0134), scorer pass rates in the console (built, ADR 0138) and run trees.
6. **Intake and write-back:** chat tools as sources (Slack done, off by default, with the result posted back in the thread, [ADR 0145](../decisions/0145-chat-intake-slack.md); Microsoft Teams part 1 done, off by default, with a "queued" answer in the channel but no result posted later, [ADR 0146](../decisions/0146-chat-intake-teams-outgoing-webhook.md); part 2, posting the result through the Bot Framework, planned), results posted back to the ticket (done for GitHub Issues, Jira and Azure Boards behind `TICKET_WRITE_BACK`, [ADR 0131](../decisions/0131-ticket-write-back.md)), watching the factory's own pull requests after they open, and a way for a local coding agent to hand work to the factory and take it back.
7. **Scale:** parallel runs, container sandboxes, cached setup per repository and preview links.

## Working with an HQ (planned)

The factory is planned to sit under an "HQ": a repository that holds a company's plans, decisions and status for both people and agents. HQ sends routine, well-shaped work to the factory and keeps complex work for agent sessions; the factory would report finished work and anything waiting on a person back to HQ. The owner's decision for gates: they are approved in HQ's queue, HQ relays each decision to the factory's gate routes, and the console mirrors it. The factory's side of the list exists: `GET /inbox` lists everything waiting on a person ([ADR 0132](../decisions/0132-waiting-on-you-inbox.md)). HQ reading it is not built yet; each product works on its own today.
