# 0059. Lesson scan, merge and aging

- **Status:** accepted
- **Date:** 2026-10-22

## Context

Stored lessons go back into prompts. A hostile lesson would be an injection path, and near-copies of one lesson crowd out others.

## Decision

`src/safety/lesson-patterns.ts` holds every hostile pattern. A lesson that matches is stored with status `quarantined`, never returned, and logged with pattern ids only. The scan runs when a lesson is written and again when it is recalled. A new lesson that closely matches one in the same category (word overlap 0.8 or more, no model call) is merged. A lesson unused for 30 days ranks after fresher matches. Document search skips quarantined lessons too (`src/retrieval/fts5-retriever.ts`).

## Consequences

The 0.8 score and 30 days come from tests only, not from real data. Pattern lists never catch everything; this is one layer.

## Where it lives in code

src/safety/, src/memory/sqlite-store.ts, src/memory/lesson-similarity.ts, src/retrieval/fts5-retriever.ts
