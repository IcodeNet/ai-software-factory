import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactGateText } from '../gate/redact';
import type { JournalMode } from '../memory/sqlite-store';
import { toFtsQuery } from '../memory/sqlite-store';
import type { CitationKind, RetrievalQuery, RetrievalResult, RetrievedItem, RetrieverPort } from '../ports/retriever';
import { tableExists } from '../lib/sqlite-table';

/**
 * Additive only. The `episodes` table belongs to the lesson store; it is read here, never written. Doc chunks keep
 * their path and line span so every hit can cite exactly where it came from.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS retrieval_files (
    path TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    hash TEXT NOT NULL,
    indexed_at TEXT NOT NULL
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_chunks USING fts5(
    body,
    path UNINDEXED,
    kind UNINDEXED,
    start_line UNINDEXED,
    end_line UNINDEXED
  );
`;

/** Plain-text formats only; anything else is skipped, so binaries never reach the index. */
export const INDEXED_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.rst', '.adoc', '.ts', '.js', '.mjs', '.cjs', '.json', '.yaml', '.yml', '.toml', '.py', '.go', '.cs', '.java', '.sh']);
const SKIPPED_DIRS = new Set(['.git', 'node_modules', 'dist', 'coverage', '.scion', '.worktrees']);
const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 5_000;

export interface ChunkOptions {
  /** Lines per chunk. */
  size: number;
  /** Lines shared by neighbouring chunks, so a passage cut at a boundary still matches. */
  overlap: number;
}

const DEFAULT_CHUNKS: ChunkOptions = { size: 30, overlap: 5 };

export interface Chunk {
  startLine: number;
  endLine: number;
  body: string;
}

/** Splits text into overlapping line windows; lines are 1-based and inclusive. Blank windows are dropped. */
export function chunkLines(text: string, options: ChunkOptions = DEFAULT_CHUNKS): Chunk[] {
  const lines = text.split(/\r?\n/);
  const step = Math.max(1, options.size - options.overlap);
  const chunks: Chunk[] = [];
  for (let start = 0; start < lines.length; start += step) {
    const window = lines.slice(start, start + options.size);
    const body = window.join('\n');
    if (body.trim().length > 0) chunks.push({ startLine: start + 1, endLine: start + window.length, body });
    if (start + options.size >= lines.length) break;
  }
  return chunks;
}

/** Folder names decide the citation kind, so a runbook hit reads as a runbook and an ADR hit as an ADR. */
export function kindForPath(relativePath: string): CitationKind {
  const parts = relativePath.toLowerCase().split('/');
  if (parts.some((part) => part === 'runbooks' || part === 'runbook')) return 'runbook';
  if (parts.some((part) => part === 'decisions' || part === 'adr' || part === 'adrs')) return 'adr';
  if (parts.some((part) => part === 'incidents' || part === 'postmortems')) return 'incident';
  return 'file';
}

/** Symlinks are not followed and every real path must stay inside the folder, so the index cannot read elsewhere. */
function listFiles(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (found.length >= MAX_FILES) return;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && !SKIPPED_DIRS.has(entry.name)) walk(full);
      if (entry.isFile() && INDEXED_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) found.push(full);
    }
  };
  walk(root);
  return found.filter((file) => isInside(root, file));
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, fs.realpathSync(file));
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export interface IndexReport {
  indexed: number;
  unchanged: number;
  removed: number;
  skipped: number;
}

export interface Fts5RetrieverOptions {
  journalMode?: JournalMode;
  chunks?: ChunkOptions;
  now?: () => Date;
}

interface ChunkRow {
  body: string;
  path: string;
  kind: CitationKind;
  start_line: number;
  end_line: number;
  score: number;
}

interface LessonRow {
  id: string;
  trigger_signature: string;
  failure_reason: string;
  remedy: string;
  score: number;
}

/**
 * Retriever over SQLite FTS5: past lessons from the lesson store plus a folder of documents. No embeddings.
 * Scores are negated BM25 (higher is better), so lesson and document hits from one query can be merged.
 */
export class Fts5Retriever implements RetrieverPort {
  readonly id = 'fts5';
  private readonly db: Database.Database;
  private readonly chunkOptions: ChunkOptions;
  private readonly now: () => Date;

  constructor(dbPath: string, options: Fts5RetrieverOptions = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.chunkOptions = options.chunks ?? DEFAULT_CHUNKS;
    this.now = options.now ?? (() => new Date());
  }

  /** Re-indexes only files whose content hash changed, and drops files that are gone. Text is redacted before storing. */
  indexDirectory(root: string): IndexReport {
    const realRoot = fs.realpathSync(root);
    const report: IndexReport = { indexed: 0, unchanged: 0, removed: 0, skipped: 0 };
    const seen = new Set<string>();
    const known = new Map(this.db.prepare<[], { path: string; hash: string }>('SELECT path, hash FROM retrieval_files').all().map((row) => [row.path, row.hash]));
    const write = this.db.transaction((relative: string, text: string, hash: string) => {
      const kind = kindForPath(relative);
      this.db.prepare('DELETE FROM retrieval_chunks WHERE path = ?').run(relative);
      const insert = this.db.prepare('INSERT INTO retrieval_chunks (body, path, kind, start_line, end_line) VALUES (?, ?, ?, ?, ?)');
      for (const chunk of chunkLines(text, this.chunkOptions)) insert.run(redactGateText(chunk.body), relative, kind, chunk.startLine, chunk.endLine);
      this.db.prepare('INSERT INTO retrieval_files (path, kind, hash, indexed_at) VALUES (?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET kind = excluded.kind, hash = excluded.hash, indexed_at = excluded.indexed_at').run(relative, kind, hash, this.now().toISOString());
    });
    for (const file of listFiles(realRoot)) {
      const relative = path.relative(realRoot, file).split(path.sep).join('/');
      if (fs.statSync(file).size > MAX_FILE_BYTES) {
        report.skipped += 1;
        continue;
      }
      seen.add(relative);
      const text = fs.readFileSync(file, 'utf8');
      const hash = createHash('sha256').update(text, 'utf8').digest('hex');
      if (known.get(relative) === hash) {
        report.unchanged += 1;
        continue;
      }
      write(relative, text, hash);
      report.indexed += 1;
    }
    const remove = this.db.transaction((relative: string) => {
      this.db.prepare('DELETE FROM retrieval_chunks WHERE path = ?').run(relative);
      this.db.prepare('DELETE FROM retrieval_files WHERE path = ?').run(relative);
    });
    for (const relative of known.keys()) {
      if (seen.has(relative)) continue;
      remove(relative);
      report.removed += 1;
    }
    return report;
  }

  async query(query: RetrievalQuery, signal?: AbortSignal): Promise<RetrievalResult> {
    signal?.throwIfAborted();
    const text = query.service ? `${query.text} ${query.service}` : query.text;
    const match = toFtsQuery(text, 12);
    const limit = Math.max(1, Math.min(query.limit, 50));
    if (!match) return { provider: this.id, items: [] };
    const wanted = (kind: CitationKind): boolean => query.kinds === undefined || query.kinds.includes(kind);
    const items = [...(wanted('lesson') ? this.lessons(match, limit) : []), ...this.documents(match, limit, query.kinds)];
    items.sort((left, right) => right.score - left.score);
    return { provider: this.id, items: items.slice(0, limit) };
  }

  close(): void {
    this.db.close();
  }

  private documents(match: string, limit: number, kinds: CitationKind[] | undefined): RetrievedItem[] {
    const docKinds = (kinds ?? ['file', 'runbook', 'adr', 'incident']).filter((kind) => kind !== 'lesson');
    if (docKinds.length === 0) return [];
    const placeholders = docKinds.map(() => '?').join(', ');
    const rows = this.db
      .prepare<unknown[], ChunkRow>(`SELECT body, path, kind, start_line, end_line, -bm25(retrieval_chunks) AS score FROM retrieval_chunks WHERE retrieval_chunks MATCH ? AND kind IN (${placeholders}) ORDER BY bm25(retrieval_chunks) LIMIT ?`)
      .all(match, ...docKinds, limit);
    return rows.map((row) => ({ citation: { kind: row.kind, ref: row.path, lineRange: { start: Number(row.start_line), end: Number(row.end_line) } }, text: row.body, score: row.score }));
  }

  /** The lesson store may not exist yet in this file; then there are simply no lesson hits. */
  private lessons(match: string, limit: number): RetrievedItem[] {
    if (!tableExists(this.db, 'episodes_fts')) return [];
    const hasStatus = this.db.prepare<[], { name: string }>(`SELECT name FROM pragma_table_info('episodes') WHERE name = 'status'`).get() !== undefined;
    const activeOnly = hasStatus ? `AND e.status = 'active'` : '';
    const rows = this.db
      .prepare<[string, number], LessonRow>(
        `SELECT e.id, e.trigger_signature, e.failure_reason, e.remedy, -bm25(episodes_fts) AS score
         FROM episodes_fts JOIN episodes e ON e.rowid = episodes_fts.rowid
         WHERE episodes_fts MATCH ? ${activeOnly} ORDER BY bm25(episodes_fts) LIMIT ?`,
      )
      .all(match, limit);
    return rows.map((row) => ({ citation: { kind: 'lesson', ref: row.id }, text: redactGateText(`${row.trigger_signature}: ${row.failure_reason}. Remedy: ${row.remedy}`), score: row.score }));
  }
}

/** One line per hit, in the form a diagnosis cites: `path:12-30` for documents, `lesson:<id>` for lessons. */
export function formatCitation(item: Pick<RetrievedItem, 'citation'>): string {
  const { citation } = item;
  if (!citation.lineRange) return `${citation.kind}:${citation.ref}`;
  return `${citation.ref}:${citation.lineRange.start}-${citation.lineRange.end}`;
}
