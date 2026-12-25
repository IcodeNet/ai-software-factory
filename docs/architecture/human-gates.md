# Human gates

- **Status:** built (store, review API, audit export, resume). The `file` and `cli` adapters and identity-provider roles are not built.
- **Types:** `src/ports/gate.ts`
- **Code:** `src/gate/`
- **Decisions:** [ADR 0013](../decisions/0013-persisted-human-gates-with-audit-log.md), [ADR 0030](../decisions/0030-sqlite-gate-store.md), [ADR 0031](../decisions/0031-gate-resume-by-tail-runtime.md), [ADR 0032](../decisions/0032-shared-gate-approve-token.md)
- **Runbook:** [human-gates.md](../runbooks/human-gates.md)

A gate is a point where a workflow stops and waits for a person.

## Two-gate pattern

Implementation status: partly built. `defect-responder` uses one gate, before a fix. Ticket-draft gates are not built.

For tickets the two gates are: **gate 1**, the `work-plan` gate, where a person reviews the plan before any code is written ([ADR 0130](../decisions/0130-stages-as-data.md), on when `factory.json` switches the plan stage on); and **gate 2**, the pull request, which a person reviews and merges on the code host. The factory never merges, so gate 2 is always there.

Workflows that create things in other systems use two gates:

1. **Gate 1, input review.** A human checks what came in (signals, a diagnosis) before any work is done on it.
2. **Gate 2, output review.** A human checks what will be sent (ticket drafts, a fix PR) before it is sent.

At each gate a reviewer can, per item: **approve**, **edit**, **reject**, or **add** a new item. A **batch reject** removes many items with one reason. Edit, reject, add and batch reject need a reason.

## Saved state, so workflows pause and resume

Implementation status: built. `SqliteGateStore` in `src/gate/sqlite-gate-store.ts`; resume in `src/gate/resume.ts`.

A step opens a gate and returns `paused`. The gate is saved in three new tables in the same SQLite file as lessons and run events (`SQLITE_DB_PATH`): `gates`, `gate_items` and `gate_audit`. The schema only adds tables, so older files open with no migration step.

Gate states:

`open` → `decided` → `confirmed` (go on), or `rejected`, `expired`, `cancelled` (stop).

- `open` while any item has no decision.
- `decided` once every item has a decision and at least one was approved, edited or added.
- `rejected` once every item was rejected.
- **Expiry.** A gate expires `GATE_EXPIRY_HOURS` after it opens (default 72). Expiry is checked every time a gate is read or decided, and by `expireDue()`. An expired gate does nothing and writes one `expire` audit entry as `system`. Nothing is sent by default.
- **Required role.** `requiredApproverRole` is checked in code against the approver. With the shared token, every approver gets the one role `gate-approver`.
- `cancelled` exists in the port but nothing sets it yet.

**Resume.** When the step opens the gate it also saves a *resume point* (the redacted event and the outputs of the earlier steps). `resumeFromGate(gateId, deps)` checks the gate is `confirmed`, builds a fresh runtime for the workflow, keeps only the steps after the gate, and runs them through the normal engine. The gate step's output becomes the confirmed gate (who, when, accepted items). A resume is claimed in the database first, so it runs once even after a double click. See [ADR 0031](../decisions/0031-gate-resume-by-tail-runtime.md).

The gateway resumes a paused workflow on its own: the `onConfirmed` hook in `src/gateway/edges.ts` calls `resumeFromGate` once a gate is confirmed. A confirmed `work-plan` gate is resumed differently: `onConfirmed` queues a job with the key `plan-resume:<gate id>`, written to the job ledger before it runs, and the job (`resumePlan` in `src/workflows/plan-resume.ts`) takes the resume claim as its first act. A double confirm resumes once. After a restart, a resume job left queued or running is rebuilt and runs again under the same key, even though its claim was already taken; the ledger row is its proof that it owns the resume. That holds with one gateway per database, the job ledger's rule. A confirm whose resume could not be queued is logged at error level and queued at the next start, or when the ticket is sent again.

### The `work-plan` gate

The plan stage of ticket-to-pr opens it after the planner answers with a valid work plan (a JSON list of steps, each with a summary and the files it touches, and a list of risks). It holds one item of type `work-plan`, asks for the `gate-approver` role, expires after `workflows.ticketToPr.plan.gate.expiryHours` hours (or `GATE_EXPIRY_HOURS`), and never asks for a second person. Its resume point also keeps the ticket (id, title, description, acceptance criteria, and `origin`, the ticket's address on its tracker when it has one, so the result can be posted back there), masked like the rest of the point, and the triage and recall outputs. The run ends with the ticket outcome `awaiting_review`; the job finishes as `done`, the Dashboard shows it as "Waiting for plan review", and it is not counted as delivered or finished. No worktree exists while it waits. On resume, the confirmed plan is checked again and a plan that is not a valid work plan stops the run with no branch; a valid one goes into the coding agent's prompt, and the pull request says the run resumed from masked ticket text. The ticket's job row then moves from "waiting for plan review" to the resumed run's result. If the same webhook job runs again while its gate is open (for example after a restart), it waits at that gate instead of planning again.

- **Approve, or edit and confirm.** An edited plan is masked like any edit, and the confirm (`/confirm` or `/approve`) is refused with `409` while any plan on the gate is not a valid work plan.
- **No add.** A `work-plan` gate holds one plan, so an `add` decision is refused with `409` (`SINGLE_ITEM_TYPES` in `src/gate/types.ts`).
- **Reject asks for changes.** A reject needs a reason. While change requests are left (`plan.maxRevisions`, kept in the resume point, never taken from the request), it queues one revision job that runs the planner again with the reason as untrusted "reviewer findings" and opens a new gate. **So one reject click starts an agent run.** At the limit a reject ends the run, and a person takes the ticket on.
- **Expiry.** A sweep expires overdue gates at start-up and every 15 minutes. An expired plan gate writes one `run.finished` event with the fault `GATE_EXPIRED` and ends the ticket's row as failed. Nothing is quarantined.

## Explicit final confirmation by a named human

Implementation status: built.

Deciding each item is not enough. A named person must press a final confirm. Only then does the gate move to `confirmed`. Their id and the time are stored on the gate and in a `confirm` audit entry. With `requireSecondPerson`, the confirmer must not be anyone who edited or added an item.

## Immutable audit log

Implementation status: built.

Every decision writes one `AuditEntry`: `who`, `when`, `gateId`, `itemId`, `beforeHash`, `afterHash`, `decision`, `reason`. Hashes are SHA-256 of the item's canonical JSON (keys sorted, no spaces). Gate-level entries (`confirm`, `expire`) use the gate id as the item id and hash the list of item hashes. SQLite triggers refuse any `UPDATE` or `DELETE` on `gate_audit`, so rows are only ever added.

`npx tsx scripts/audit-export.ts --format csv|json [--gate <id>] [--out file]` writes the log. CSV cells that start like a spreadsheet formula get a leading quote.

## Redaction

Every payload, edited payload, added item, reason and resume point is redacted before it is written. Keys that name a secret (token, password, api key, cookie, session, email and similar) lose their whole value. Free text is masked with the shared rules from `src/events/redact.ts` ([ADR 0021](../decisions/0021-run-events-and-live-stream.md), item 7): bearer tokens, `key=value` secrets with any prefix (`VCS_TOKEN=`, `TRACKER_PAT:`), known token shapes with or without a digit, signed web tokens, URL credentials, private keys and email addresses. A key naming a personal access token (`TRACKER_PAT`) loses its whole value too. Ids, commit hashes and fingerprints are left as they are. Item hashes are of the redacted payload, which is what a reviewer saw.

## Gate adapters

| Adapter | Status | Use |
| --- | --- | --- |
| `http` | built: `createGateRouter` in `src/gate/http.ts` | A small authenticated API. It has no routes unless `GATE_APPROVE_TOKEN` is set. |
| `cli` | not built | A local command to list, decide and confirm. |
| `file` | not built | Decisions written to a file in a reviewed repo. |

### HTTP routes

Every route needs `Authorization: Bearer <GATE_APPROVE_TOKEN>`. The token is compared in constant time (both sides hashed, then `timingSafeEqual`). Write routes also need `x-gate-approver: <handle>` (letters, digits, `.`, `_`, `-`; no email addresses).

| Method and path | Does |
| --- | --- |
| `GET /gates` | Lists open and decided gates (expires overdue ones first). |
| `GET /gates/:id` | One gate with its items. |
| `GET /gates/:id/audit` | The audit entries for one gate. |
| `POST /gates/:id/decisions` | One decision: `{ "kind": "approve" \| "edit" \| "reject" \| "add" \| "batch_reject", ... }`. |
| `POST /gates/:id/confirm` | The final yes. |
| `POST /gates/:id/approve` | Approves every undecided item, then confirms. Optional `{ "reason" }`. |
| `POST /gates/:id/reject` | Rejects every item. Needs `{ "reason" }`. |

Answers: `401` bad token, `400` bad body or handle, `404` unknown gate, `409` the store refused (expired, wrong state, missing reason, second-person rule, an `add` on a `work-plan` gate, or a confirm while an edited plan is not a valid work plan).

With one shared token, the handle is *claimed* by whoever holds the token, not proven. That is a known limit; see [ADR 0032](../decisions/0032-shared-gate-approve-token.md).

## Open questions

1. ~~Where does the audit log live?~~ The SQLite file, with append-only triggers. Anyone with file access can still drop the table; export the log to a store admins cannot edit if that matters.
2. How long is the audit log kept? Today: forever. There is no purge.
3. Which identity provider supplies `Approver.roles`? Today: none; the shared token gives one role.
4. ~~What is the default expiry?~~ 72 hours (`GATE_EXPIRY_HOURS`).
5. Should expiry send a reminder first, through `NotifyPort`? Not built.
