# 0033. FTS5 retrieval over lessons and a docs folder, with citations

- **Status:** accepted
- **Date:** 2026-10-22

## Context

The defect-responder must cite what it relied on. Embeddings need a model and a vector store. The project defaults to free, local parts (ADR 0016), and FTS5 is already compiled in and used for lessons (ADR 0002).

## Decision

`Fts5Retriever` (`src/retrieval/fts5-retriever.ts`) implements `RetrieverPort` with no embeddings. It reads the lesson index (`episodes_fts`) from the shared file without writing to it. It indexes a user folder (`RETRIEVAL_DOCS_DIR`) into its own `retrieval_chunks` FTS5 table. Files are cut into overlapping 30-line windows; each hit cites the file and the 1-based line range. Folder names set the citation kind: `runbooks/` gives `runbook`, `decisions/` or `adr/` gives `adr`, `incidents/` gives `incident`. Only plain-text extensions are read. Files over 512 KB are skipped. Symlinks are not followed, and every real path must stay inside the folder. Text is redacted before it is stored. Re-indexing skips files whose hash did not change and drops files that are gone. Scores are negated BM25, so lesson and document hits can be merged.

## Consequences

- No new service and no model call to search.
- Keyword search misses paraphrases. An embeddings adapter can sit behind the same port later.
- Line ranges are window ranges, not the exact matching line.
- The index is built on demand (`indexDirectory`); nothing refreshes it on a timer yet.

## Where it lives in code

- `src/retrieval/fts5-retriever.ts`
