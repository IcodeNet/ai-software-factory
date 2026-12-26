# AGENTS.md

AI Software Factory: a ticket, defect or signal comes in, and a verified pull request or a reviewed action goes out. It is a Node 22 / TypeScript gateway (Express, SQLite). The defaults are free and local. Treat all code as production.

## Commands

Use Node 22 (`.nvmrc`).

```sh
npm run typecheck          # tsc --noEmit
npm run typecheck:scripts  # tsc for scripts/
npm run lint               # oxlint src; warnings fail it too (--deny-warnings)
npm test                   # vitest run
npm run build              # dist/; `npm run doctor` runs the built bundle
npm run dev                # gateway with reload
npm run factory -- doctor  # set up and check: also `config show|check|schema|init|set|unset`, `definition validate|schema`, `improve propose [--open-pr]`, `demo` and `mcp` (read-only MCP server on stdio; run as `npm run --silent factory -- mcp`)
npm run sample:ticket      # offline end-to-end run, no keys needed
npm run replay:golden      # 5 invented tickets; exits 1 if an outcome changes
npm run factory -- bench   # the golden tickets under the defaults, each --definition and each --overlay; table or --json, --out saves it
npm run hooks:install      # git hooks from .agents/hooks
npm run build:ui           # the browser pages into dist/ui; `npm run ui` refuses to start without it
npm run typecheck:ui       # tsc for ui/
npm run ui                 # the local setup, monitor and cost pages
npm run ui:check           # drives the pages in a real browser (47 checks); needs Chrome
npm run standins           # local fake ticket sender, tracker and agent, for testing by hand
```

Other offline samples: `sample:events`, `sample:workflow` (`-- --plan` for the plan gate, `-- --plan --reject` with a round of changes), `sample:chain`, `sample:defect`, `sample:risk`. Also `cost:report` and `audit:export`.

Run `npm run typecheck && npm run typecheck:scripts && npm run typecheck:ui && npm run lint && npm test && npm run sample:ticket && npm run replay:golden` before you commit; the CI job runs the last two, and a change to what blocks a ticket can break them without breaking a unit test. Run `sh .agents/hooks/secret-scan.sh`, `vendor-name-check.sh` and `docs-sync-check.sh` too. After changing the secret scan, run `sh .agents/hooks/secret-scan.test.sh`.

## Where to look

| You are changing | Read first |
| --- | --- |
| Anything | `docs/README.md` (index), `docs/architecture/components.md` |
| A provider behind a port (model, decision, agent runner) | skills `add-model-adapter`, `add-decision-adapter`, `add-agent-runner`; `src/ports/` |
| An environment variable | skill `add-env-setting`; `src/config/env.ts`, `.env.example`, `README.md` |
| Setting up or checking the project | skill `factory-setup`; `docs/agent-setup.md`; `src/cli/` |
| A workflow, persona or hook | `docs/architecture/workflows.md`, `personas.md`, `hooks.md`; `src/workflows/`, `personas/` |
| An input source, ticket or notify adapter, routing | `docs/architecture/pluggable-edges.md`; `src/adapters/source|ticket|notify`, `src/router/` |
| The setup and monitor pages (`factory ui`) | ADRs 0081 and 0083; `ui/src/`, `ui/static/`, `src/ui/server.ts`; `npm run ui:check` |
| Scheduled gap scans | ADR 0084; `src/scan/`, `src/ports/scanner.ts`; settings `SCAN_*` |
| Self-improvement (agent scan, draft or auto) | ADR 0107; `src/scan/agent-scanner.ts`, `src/scan/queue-ticket.ts`, `personas/improver.md`; `SELF_IMPROVE_MODE` |
| Proposals to change `factory.json` from repeated failures (`improve propose`, its gateway timer, and the model step for unclassified causes, whose labels may count towards a pull request) | ADRs 0135 and 0147 (proposed: personas and workflows as targets); `src/improve/` (`classify.ts` is the model step; `persona-lessons.ts` holds the fixed lesson lines and adds one to a persona file; `instruction-loads.ts` records which instruction files each gateway start loaded, only when `IMPROVE_PROPOSE_TARGETS` is set; `persona-proposals.ts` is the persona dry run in the report), `src/cli/commands/improve.ts`; `docs/guide/improvement-proposals.md`; `IMPROVE_PROPOSE_*` (`IMPROVE_PROPOSE_TARGETS`: with a target set the gateway records `instruction_loads`; with `personas` the report lists lessons and `--open-pr` opens one pull request for an approved lesson; with `workflows`, `workflow-proposals.ts` proposes rules W2 (a longer plan gate expiry) and W1 (the plan stage switched on after repeated rejected reviews or failed repairs that a lesson did not stop); `earlier-changes.ts` is the report's before-and-after section), `IMPROVE_CLASSIFY_*` |
| Run cost, agent cost or the spending limit | ADRs 0100, 0101, 0104 and 0106; `src/cost/`, `docs/runbooks/cost-tracking.md`; `COST_*` |
| The commit author the factory uses | ADR 0102; `src/vcs/git-workspace.ts`; `COMMIT_AUTHOR_NAME`, `COMMIT_AUTHOR_EMAIL` |
| The look of the pages (colours, logo) | ADR 0105; `ui/static/tokens.css`, `ui/static/app.css`, `src/ui/contrast.test.ts` |
| Replay, stop or session reuse of a run | ADRs 0086, 0088 and 0087; `ui/src/replay.ts`, `src/workflows/run-registry.ts`, `src/gateway/stop-router.ts`, `AGENT_REUSE_SESSION` |
| A check before the push, or a fault code | ADRs 0085 and 0077; `src/gateway/verify.ts`, `src/fault/taxonomy.ts` |
| Reading or repairing a pull request, or the Fix popup | ADRs 0089 and 0090; `src/vcs/pull-request-status.ts`, `src/cli/commands/pr.ts`, `ui/src/fix-popup.tsx` |
| Which repository the factory works on by default | ADR 0091; `src/config/env.ts` (`REPO_PATH` defaults to the factory's own checkout) |
| The Docs, Services, Pipeline screens or the ticket form | ADRs 0092, 0093, 0096 and 0097; `src/ui/docs.ts`, `src/ui/services.ts`, `src/ui/ticket-form.ts`, `ui/src/pipeline-page.tsx`, `ui/src/ticket-form.tsx`; `docs/tickets.md` |
| The metrics summary (`GET /metrics/summary`) and the Dashboard's Last 30 days panel | ADRs 0128 and 0134; `src/metrics/summary.ts`, `src/events/http.ts`, `ui/src/metrics-panel.tsx` |
| Run-level scorers (grades on each finished run, `SCORERS_*`) | ADR 0138; `src/scorers/`, `src/metrics/summary.ts`, `src/bench/bench.ts` |
| The "waiting on you" inbox (`GET /inbox`) | ADR 0132; `src/inbox/`, `ui/src/waiting-panel.tsx` |
| The read-only factory MCP server (`factory mcp`) | ADRs 0133 and 0142 (it serves protocol revisions 2025-11-25 and 2026-07-28); `src/mcp/`, `src/cli/commands/mcp.ts`; `docs/architecture/mcp-spec-audit.md`; `docs/guide/factory-mcp.md` |
| A check before the agent starts, or what a job produced | ADRs 0094 and 0095; `BASELINE_CHECK`, `src/gateway/job-result.ts`, `src/ledger/job-ledger.ts` |
| Branch or folder names from a ticket id | `src/lib/ticket-slug.ts` |
| Chat intake (a ticket from a Slack mention, the reply in its thread; or a Teams outgoing webhook, answered "queued" in its response) | ADRs 0145 and 0146; `src/adapters/source/slack.ts`, `src/adapters/source/teams.ts`, `buildChatReply` in `src/adapters/source/index.ts`, `SourcePort.reply`, `src/gateway/write-back.ts`; `docs/guide/chat-intake.md`; `CHAT_REPLY_TOKEN`, `CHAT_ALLOWED_WORKSPACES`, `CHAT_ALLOWED_TENANTS` |
| Putting ticket, defect or signal text into a prompt | ADR 0127; `untrustedBlock` in `src/lib/untrusted-text.ts` |
| The factory definition (`factory.json`) | ADR 0126; `docs/architecture/factory-definition.md`; `src/definition/` (`apply.ts` is the merge), `src/cli/commands/definition.ts`; `FACTORY_DEFINITION` |
| Which settings file the gateway reads | `src/lib/load-env.ts` (shell, then `.env`, then `FACTORY_DEFINITION`; `factory.env` is no longer read, ADR 0122) |
| Benchmarks and golden replay (`factory bench`, `replay:golden`) | ADR 0136; `docs/guide/benchmarks.md`, `docs/runbooks/golden-replay.md`; `src/bench/`, `src/cli/commands/bench.ts` |
| Local stand-ins for manual testing | ADR 0082; `src/standins/`, `scripts/standins.ts` |
| A human gate | `docs/architecture/human-gates.md`; `src/gate/` |
| The risk-capture workflow | `docs/architecture/risk-capture.md`; `src/risk/` |
| Stored data or lessons | `docs/architecture/data-model.md`; `src/memory/`, `src/ledger/` |
| The AEEP pull-request gateway core (fence, in-flight window, and the inbound revocation and grant route: composed behind the switch, off by default, and mounted nowhere until a host is passed) | ADRs 0139 and 0143; `docs/architecture/aeep-pr-gateway.md`; `src/gateway/aeep-pr-gateway.ts`; grant intake `src/gateway/aeep-grant-intake.ts`; the inbound route `src/gateway/aeep-inbound-http.ts`; the GitHub effect `src/adapters/vcs/github-aeep-pr-effect.ts`; the repair job `src/gateway/aeep-pr-repair-wiring.ts`, `src/adapters/vcs/github-aeep-pr-repair.ts` and the shared tick in `src/scan/wire.ts`; stray branch removal and old-row pruning in the same job (`RemoteBranchPort` in `src/ports/vcs.ts`); the switch `AEEP_PR_GATEWAY_ENABLED`, the author id `AEEP_GATEWAY_AUTHOR_ID`, `src/gateway/aeep-pr-entry.ts` and the composition `src/gateway/aeep-pr-composition.ts` |
| An AEEP reassignment hold after a revoked attempt (settlement from evidence, `aeep clear-hold`; the ledger step, the repair job's closing record and the settlement sweep of held heads run with the repair job behind the switch; the recovery route is not mounted yet) | issue #105 ("AEEP PR gateway: what must exist before the switch is turned on"); ADR 0144; `docs/architecture/aeep-pr-gateway.md` ("Reassignment hold"); `src/gateway/aeep-settlement.ts`, `src/gateway/aeep-settlement-sweep.ts`, `src/gateway/aeep-recovery-http.ts`, `src/cli/commands/aeep.ts`; `settleAeepEffect` and `clearAeepHold` in `src/ledger/job-ledger.ts`; `AEEP_OPERATOR_TOKEN` |
| A design decision | skill `write-adr`; `docs/decisions/` (next free number) |
| Outside articles and the ideas taken from them | `docs/references/README.md` |
| A branch named `quarantine/<ticket>` | skill `triage-quarantined-branch` |

The docs-sync hook points here when source changes without a doc change. Update the matching doc in the same change.

## Rules

- **Vendor neutral.** Names of vendors, products and clouds live only in adapter ids and `src/adapters/**`. Settings, types and file names stay neutral. Check with `sh .agents/hooks/vendor-name-check.sh`.
- **Free by default.** A new feature must work with the local defaults. Paid or hosted services are optional adapters.
- **Secrets.** Never write a key, token or password in code, tests, docs or logs. Tests use invented values. Secrets stay out of prompts, the database and events. `sh .agents/hooks/secret-scan.sh` checks staged files. The `factory` command never reads, prints or writes a secret value.
- **Personal data.** Text from tickets, signals and agents is masked by `src/gate/redact.ts` or `src/events/redact.ts` before it is stored or logged. Add new stored text columns to `src/lib/redaction-coverage.test.ts`.
- **No shell strings.** Run commands with `src/lib/run-command.ts` and an argument list.
- **Agents are fenced.** An agent run gets no gateway secrets. A change outside the persona's allowed paths is refused and never pushed. A failed ticket ends on a `quarantine/<ticket>` branch; nothing is deleted.
- **Additive storage.** SQLite changes add tables or columns only, so old database files keep opening.
- **Defaults off.** A new safety or ops setting defaults to off (`0` or empty) unless tests show the old behaviour is unchanged when it is on.
- **Logging.** In `src/`, log through the pino `logger`. Never `console.*`. Never log request bodies or model text. The `factory` command prints only through `src/cli/output.ts`.
- **Sample data.** Examples and tests use invented data (for example "Acme Widgets"). Never copy real company, product or person data.
- **Fix lines are tested by following them.** A Fix text the product shows must be run for real, in a fresh shell, and shown to remove the error. A shared secret is made once and read back from a file, never regenerated per shell.
- **UI changes are checked in a browser.** Add a check to `scripts/ui-check.ts`. The pages must not scroll sideways at 390 px wide, and text must keep a 4.5:1 contrast in both themes (`src/ui/contrast.test.ts`).
- **Bind address.** The setup and monitor servers listen on `127.0.0.1` only.

## Code style

- One terse `//` line, or a `/** */` block. Never stack `//` lines. Explain why, not what.
- No `any`. Avoid `as unknown as`. Read outside data through a zod schema.
- Tests sit next to the file: `thing.ts` and `thing.test.ts`. Names read `should <behaviour> when <condition>`. Assert against literals; no logic in a test. A fixture used twice goes in `__mocks__/makeMock<Thing>.mock.ts`.
- Property tests are the accepted exception to "no logic in a test": their generators and oracles live under `__mocks__` (for example `src/cli/__mocks__/addressProbe.mock.ts`), and the test compares their output with literals.
- Delete code that is no longer used. Do not leave history notes in comments.

## Git

- Work on `main` with plain commits and a plain `git push`. Never `--amend` or `--force-with-lease` on `main`: it holds a merged pull request, so its history cannot be rewritten.
- After a push, wait for the `ci` run on that commit and read its result.
- **Development branches.** Do not start human work on an `aeep/` branch. Once the AEEP repair job runs, a draft pull request by a person from that prefix is closed as `foreign-author`. Use another prefix, such as `feature/` or `fix/`.
- Do not commit `.env`, `factory.env`, `node_modules`, `dist`, or database files.
- `docs/references/` holds full copies of outside articles for private reference. Delete those PDFs before the repository goes public.
- Apply any setting for the current session only (an environment variable or an inline flag), not to a permanent config.

## Verify, then say so

Say "done" only after the commands above have run and passed. Report what you ran, and what you could not run, such as a live vendor webhook or a real agent CLI. A passing unit test is not a live test.
