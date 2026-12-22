# 0040. Risk taxonomy file and signal retention

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The risk-capture workflow ([risk-capture.md](../architecture/risk-capture.md)) reads what a project team wrote, scores possible risks and drafts tickets. Two things need a firm rule. First, the scoring must use the team's own categories and scales, not labels a model invents. Second, the collected text holds personal data, so it must not be kept longer than needed.

## Decision

**Taxonomy.** The user supplies one JSON file, named by `RISK_TAXONOMY_PATH`. It is checked with zod (`src/risk/taxonomy.ts`) at load time. It holds:

- `categories`: id, label, optional description and hint phrases.
- `scales`: ordered `likelihood` and `impact` lists, lowest first, and an optional `velocity` list.
- `priority.bands`: named ranges over `likelihood index * impact index`. The bands must cover 1 to the maximum product with no gaps and no overlaps.
- `scoringHints`: short rules shown to the model.
- `minConfidence`: a model answer below this is not used.

The file is JSON, not YAML, because the project already reads JSON with zod and adds no parser. Unknown keys are refused, so a typo fails at load. A symlink is refused.

**Scores.** The model gets only labels from the taxonomy and the masked excerpt. The reply is checked against a strict schema. A label not on its scale, a category not in the list, a confidence below the floor, or the model saying it cannot tell, all give `unclear` with the reasons. The code never picks the nearest label. Unclear scores still go to a human as drafts labelled `risk:unclear`.

**Retention.** Masked signals are stored in a new `risk_signals` table in the existing SQLite file (`src/risk/signal-store.ts`). The table is additive (`CREATE TABLE IF NOT EXISTS`), like the gate tables. `RISK_RETENTION_DAYS` (default 30, minimum 1) sets the window. `purgeExpiredSignals` deletes older rows and writes one `purge` entry to the append-only `risk_audit` table, even when it removes nothing. There is no setting that turns the purge off. It runs at gateway startup and then every `JOB_LEDGER_PURGE_HOURS` (ADR 0050 note).

**Allow-list.** `RISK_PROJECTS` lists the projects a scan may read. Empty allows none. The scan checks the list before it calls any source.

## Consequences

- A team can change its scales without a code change. A broken file stops at load, and `npm run doctor` can report it once wired.
- A score is either fully inside the taxonomy or marked unclear. Reviewers see why.
- Signals cannot outlive the window by default. The purge is itself on record.
- Gate items and the gate audit log are not purged by this rule. Gate payloads hold the same masked excerpts. Their retention is still an open question.
- The purge runs only where a caller invokes it. The gateway does not call it yet.

## Where it lives in code

- `src/risk/taxonomy.ts`, `src/risk/scorer.ts`, `src/risk/signal-store.ts`, `src/risk/projects.ts`, `src/risk/privacy.ts`
- `src/config/env.ts` (`riskCaptureSchema`), `src/doctor/risk-checks.ts`
- `examples/risk/taxonomy.json`
