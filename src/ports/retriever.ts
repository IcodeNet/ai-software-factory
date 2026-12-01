/**
 * Retrieval port for RAG (retrieval-augmented generation: look things up first, then let the model use them).
 * Every item carries a citation, so a diagnosis can point at what it relied on.
 */
export type CitationKind = 'file' | 'incident' | 'runbook' | 'adr' | 'lesson';

export interface Citation {
  kind: CitationKind;
  /** File path, incident id, runbook path, ADR number or lesson id. */
  ref: string;
  /** 1-based, inclusive line span for files and documents. */
  lineRange?: { start: number; end: number };
}

export interface RetrievedItem {
  citation: Citation;
  /** The matched passage, already redacted. */
  text: string;
  /** Higher is more relevant. Comparable only within one result set. */
  score: number;
}

export interface RetrievalQuery {
  text: string;
  /** Limit to these kinds; all kinds when omitted. */
  kinds?: CitationKind[];
  limit: number;
  /** Narrow to one service when the event names one. */
  service?: string;
}

export interface RetrievalResult {
  /** Adapter id, for example `fts5` or `embeddings`. */
  provider: string;
  items: RetrievedItem[];
}

export interface RetrieverPort {
  readonly id: string;
  query(query: RetrievalQuery, signal?: AbortSignal): Promise<RetrievalResult>;
}
