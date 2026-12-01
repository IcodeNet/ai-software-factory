# 0002. SQLite FTS5 for episodic memory

- **Status:** accepted
- **Date:** 2026-10-22

## Context

When a run fails and then heals, we want the next similar ticket to avoid that mistake. That needs a small store of lessons, and a way to find the relevant ones from ticket text. A vector database would add a service, an embedding model, and more cost.

## Decision

Store lessons in one SQLite table, `episodes`. An external-content FTS5 index sits beside it, kept in sync by insert, update and delete triggers. Recall uses BM25 ranking and returns the top 2. Query words are quoted, so user text cannot become FTS5 syntax. The driver is `better-sqlite3` (synchronous, in-process).

## Consequences

- No extra service. One file to back up.
- Keyword matching misses lessons phrased differently from the ticket. That is good enough for error messages and file names, which repeat word for word.
- SQLite allows one writer. On Azure Files this means one replica, and `journal_mode=DELETE` instead of WAL.
- `better-sqlite3` is a native addon tied to a Node version. See [0006](0006-pinned-node-version-and-better-sqlite3.md).

## Where it lives in code

- `src/memory/sqlite-store.ts`, `src/memory/reflector.ts`
