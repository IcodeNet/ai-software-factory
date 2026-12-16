# Risk capture workflow

- **Status:** partly built (see the status line in each section)
- **Code:** `src/workflows/risk-capture.ts`, `src/risk/`, `src/doctor/risk-checks.ts`, `scripts/sample-risk.ts`
- **Types:** `src/ports/source.ts` (`collect`), `src/ports/gate.ts`, `src/ports/ticket.ts`, `src/ports/ticket-template.ts`
- **Decisions:** [ADR 0013](../decisions/0013-persisted-human-gates-with-audit-log.md), [ADR 0031](../decisions/0031-gate-resume-by-tail-runtime.md), [ADR 0040](../decisions/0040-risk-taxonomy-and-retention.md)

A generic third workflow. It reads what a project team said and wrote over a time window, finds possible risks, and turns the confirmed ones into tickets. People decide at every step that matters.

```mermaid
flowchart LR
  C[scan: collect signals] --> R[mask + store]
  R --> G1{gate 1<br/>signal-review}
  G1 --> S[score vs taxonomy]
  S --> D[draft tickets]
  D --> G2{gate 2<br/>ticket-review}
  G2 --> N{"Create N tickets?"}
  N --> T[create tickets]
  T --> A[(audit trail)]
```

## Steps

Implementation status: built, unit tested and wired into the gateway. It is on only when `RISK_TAXONOMY_PATH` is set. Start a scan with `POST /risk/scans` (needs the gate approve token). Run it offline with `npx tsx scripts/sample-risk.ts`. Live scoring against a model was not run: the local model was not pulled (see [Not built yet](#not-built-yet)).

The workflow id is `risk-capture`. It starts on a `signal` event from source `risk-scan`, built by `riskScanEvent({ project, from, to })`. The project goes in `service` and the window in `body`, because the stored resume point drops `raw`.

1. **scan.** Checks the project against `RISK_PROJECTS` before any source is read. Calls `collect()` on each pull source it was given, for example the `file` drop-folder source. Keeps only `signal` events, at most 100 per scan. Masks each title and body to a short excerpt and stores it in `risk_signals`. Writes a `scan` audit entry. No signals: the run is skipped.
2. **signal-review (gate 1).** Opens a gate with one `risk-signal` item per signal and pauses. A reviewer approves, edits, rejects, batch-rejects or adds signals, then confirms.
3. **score.** Runs after gate 1 is confirmed and resumed. Scores each accepted item with one low-tier ModelPort call against the taxonomy. The reply is schema-checked. A label outside the taxonomy, a confidence below its floor, or the model saying it cannot tell, gives `unclear` with reasons. A score is never guessed. Scored items below `RISK_MIN_SCORE` are dropped and logged. Unclear items go on to drafts so a person sees them.
4. **draft.** Builds one draft per item from the user's ticket template (one marked section per field, plus acceptance criteria). Checks it with the template validator and `TicketPort.create(..., { dryRun: true })`. Warnings ride along on the draft.
5. **ticket-review (gate 2).** Opens a second gate with one `risk-ticket-draft` item per draft and pauses. A reviewer approves, edits, rejects or adds drafts.
6. **Named confirmation.** `confirmTicketCreation(gates, riskStore, gateId, approver, n)` asks `Create N tickets?`. It confirms the gate only when `n` equals the number of drafts not rejected. It writes a `confirm` entry with the question.
7. **create.** Runs after gate 2 is confirmed and resumed. Creates each accepted draft through `TicketPort.create`. One attempt only, so a retry never files a ticket twice. Each result is a `create` or `create_failed` audit entry.

### Two gates and resume

`resumeFromGate` (`src/gate/resume.ts`) handles both gates with no change to the gate code or the engine. Each gate saves its own resume point with the step id it paused at. The tail runtime starts at the step after that id. The second gate's resume point holds the outputs of `scan`, `signal-review`, `score` and `draft`, so `create` has all it needs.

## Taxonomy file

Implementation status: built. Schema in `src/risk/taxonomy.ts`. Sample in `examples/risk/taxonomy.json`. See [ADR 0040](../decisions/0040-risk-taxonomy-and-retention.md).

Invented sample data:

```json
{
  "version": 1,
  "categories": [{ "id": "supplier", "label": "Supplier or third party", "hints": ["vendor delay"] }],
  "scales": {
    "likelihood": ["rare", "unlikely", "possible", "likely", "almost_certain"],
    "impact": ["minimal", "minor", "moderate", "major", "severe"],
    "velocity": ["slow", "moderate", "fast"]
  },
  "priority": { "bands": [{ "name": "low", "min": 1, "max": 4 }, { "name": "medium", "min": 5, "max": 11 }, { "name": "high", "min": 12, "max": 25 }] },
  "scoringHints": ["If the text names no consequence, mark the signal unclear."],
  "minConfidence": 0.6
}
```

Priority is `likelihood index * impact index`, both 1-based. The bands must cover 1 to the maximum with no gaps.

## Example run

Implementation status: built. This is what `scripts/sample-risk.ts` prints, in short. Invented sample data.

- Project `acme-widgets`. 4 signals from the drop folder. An email and a phone number are masked.
- Gate 1, reviewer `casey.reviewer`: approves 2, edits 1, batch-rejects 1 ("social chat"), adds 1.
- Scores: one `high`, one `medium`, two `unclear`.
- Gate 2, reviewer `morgan.lead`: approves 2, edits 1 title, rejects 1.
- `Create 3 tickets?` yes. 3 tickets are created by the in-memory ticket adapter.

## Controls

| Control | Status |
| --- | --- |
| Project allow-list (`RISK_PROJECTS`), checked before any source is read | built |
| Masking before storage, before the gate and before any model call (`src/risk/privacy.ts` reuses the gate and run-event redactors and adds a phone rule) | built |
| Retention purge of stored signals (`RISK_RETENTION_DAYS`, default 30, each purge logged) | built: runs at gateway startup and every `JOB_LEDGER_PURGE_HOURS` |
| Append-only audit: gate decisions in `gate_audit`, workflow events in `risk_audit` | built |
| Pull mode only | built: the workflow only calls `collect()` |
| `Create N tickets?` count check | built as `confirmTicketCreation`; the HTTP `/gates/:id/confirm` and `/approve` routes enforce it through `beforeConfirm`, so the body must carry `{"ticketCount": N}` and a wrong count returns 409 |

## Not built yet

- **Scheduled scans.** Nothing runs a scan on a timer. A person or another system calls `POST /risk/scans`.
- **Chat, meeting, email and document sources.** Only the `file` drop folder has `collect()`.
- **`risk-scorer` and `ticket-writer` personas.** The steps name no persona, because neither persona file exists.
- **Gate payload retention.** Gate items and the gate audit log are not purged. Stored signals are purged after `RISK_RETENTION_DAYS`, at startup and every `JOB_LEDGER_PURGE_HOURS`.
- **Live scoring.** The scan, the first gate and the resume were run against a real server. Scoring, the second gate and ticket creation ran only offline, because the local model was not pulled.

## Open questions

1. Which chat, meeting, email and document systems are in scope first?
2. Who owns the taxonomy file, and who may change it?
3. Who may add a project to the allow-list?
4. Do gate items and audit entries follow the signal retention, or a longer one?
5. Is consent or notice needed from people whose messages are collected?
