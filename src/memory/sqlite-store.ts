import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { redactGateText } from '../gate/redact';
import type { Logger } from '../logging/logger';
import { logUnsafeLesson, scanLessonText } from '../safety';
import { isNearDuplicate } from './lesson-similarity';

export interface Episode {
  id: string;
  category: string;
  triggerSignature: string;
  contextSummary: string;
  failureReason: string;
  remedy: string;
  timestamp?: string;
}

/** What happened to a recorded lesson. `merged` names the existing lesson it was folded into. */
export type RecordOutcome = { status: 'stored'; id: string } | { status: 'merged'; id: string } | { status: 'quarantined'; id: string; matched: string[] };

export interface MemoryStore {
  recordEpisode(episode: Episode): RecordOutcome;
  retrieveRelevantMemories(queryText: string, limit?: number): Episode[];
  /** A run that was given these lessons ended with a pushed change: count it, so useful lessons can be told apart. */
  markHelped(ids: readonly string[]): void;
  /** A run that was given these lessons was still held for a person: count it, and retire a lesson that keeps missing. */
  markMissed(ids: readonly string[]): void;
  isHealthy(): boolean;
  close(): void;
}

export type JournalMode = 'WAL' | 'DELETE';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS episodes (
    id TEXT PRIMARY KEY,
    category TEXT NOT NULL,
    trigger_signature TEXT NOT NULL,
    context_summary TEXT NOT NULL,
    failure_reason TEXT NOT NULL,
    remedy TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
    trigger_signature,
    context_summary,
    failure_reason,
    remedy,
    content='episodes',
    content_rowid='rowid'
  );

  CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
    INSERT INTO episodes_fts(rowid, trigger_signature, context_summary, failure_reason, remedy)
    VALUES (new.rowid, new.trigger_signature, new.context_summary, new.failure_reason, new.remedy);
  END;

  CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
    INSERT INTO episodes_fts(episodes_fts, rowid, trigger_signature, context_summary, failure_reason, remedy)
    VALUES ('delete', old.rowid, old.trigger_signature, old.context_summary, old.failure_reason, old.remedy);
  END;

  CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE ON episodes BEGIN
    INSERT INTO episodes_fts(episodes_fts, rowid, trigger_signature, context_summary, failure_reason, remedy)
    VALUES ('delete', old.rowid, old.trigger_signature, old.context_summary, old.failure_reason, old.remedy);
    INSERT INTO episodes_fts(rowid, trigger_signature, context_summary, failure_reason, remedy)
    VALUES (new.rowid, new.trigger_signature, new.context_summary, new.failure_reason, new.remedy);
  END;
`;

/**
 * Columns added after the first release. SQLite cannot add a column with IF NOT EXISTS, so each is added only when
 * `table_info` lacks it; a database from before them opens unchanged and its rows get the defaults.
 */
const ADDED_COLUMNS: readonly { name: string; ddl: string }[] = [
  { name: 'status', ddl: "status TEXT NOT NULL DEFAULT 'active'" },
  { name: 'seen_count', ddl: 'seen_count INTEGER NOT NULL DEFAULT 1' },
  { name: 'use_count', ddl: 'use_count INTEGER NOT NULL DEFAULT 0' },
  { name: 'last_used_at', ddl: 'last_used_at TEXT' },
  { name: 'helped_count', ddl: 'helped_count INTEGER NOT NULL DEFAULT 0' },
  { name: 'missed_count', ddl: 'missed_count INTEGER NOT NULL DEFAULT 0' },
];

/** Misses before a lesson can be retired; below this, one bad ticket says little about the lesson. */
export const STALE_AFTER_MISSES = 3;

export interface MemoryStoreOptions {
  journalMode?: JournalMode;
  /** Receives the line for each blocked lesson. Without one, blocked lessons are still kept out of prompts. */
  logger?: Pick<Logger, 'warn'>;
  /** A lesson neither recorded nor recalled for this many days ranks after every fresher match. */
  staleAfterDays?: number;
  /** Clock for created and last-used times; tests pass a fixed one. */
  now?: () => Date;
}

export const DEFAULT_STALE_AFTER_DAYS = 30;

/** Candidates read per recall before unsafe ones are filtered out, so a filtered row does not shrink the result. */
const RECALL_HEADROOM = 10;
const DEDUPE_CANDIDATES = 20;

/** SQLite's CURRENT_TIMESTAMP format, so rows written with a clock read back like the old default ones. */
function sqliteTime(date: Date): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

interface EpisodeRow extends Episode {
  rowid: number;
}

/** FTS5 treats AND/OR/NOT/NEAR as operators, so they are dropped and every term is quoted. */
const FTS_OPERATORS = new Set(['and', 'or', 'not', 'near']);

export function toFtsQuery(queryText: string, maxTerms = 8): string {
  const terms = queryText
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s]/gu, ' ')
    .split(/\s+/)
    .filter((term) => term.length > 2 && !FTS_OPERATORS.has(term));
  return [...new Set(terms)]
    .slice(0, maxTerms)
    .map((term) => `"${term}"`)
    .join(' OR ');
}

export class SQLiteMemoryStore implements MemoryStore {
  private readonly db: Database.Database;
  private readonly logger?: Pick<Logger, 'warn'>;
  private readonly staleAfterDays: number;
  private readonly now: () => Date;

  /**
   * WAL is fastest locally; DELETE is needed on SMB shares such as Azure Files, which lack the shared memory WAL
   * relies on. The second argument may still be a bare journal mode, as before options existed.
   */
  constructor(dbPath: string, options: JournalMode | MemoryStoreOptions = {}) {
    const settings: MemoryStoreOptions = typeof options === 'string' ? { journalMode: options } : options;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    }
    this.logger = settings.logger;
    this.staleAfterDays = settings.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS;
    this.now = settings.now ?? (() => new Date());
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${settings.journalMode ?? 'WAL'}`);
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.addMissingColumns();
  }

  private addMissingColumns(): void {
    const present = new Set((this.db.prepare('PRAGMA table_info(episodes)').all() as { name: string }[]).map((column) => column.name));
    for (const column of ADDED_COLUMNS) {
      if (!present.has(column.name)) this.db.exec(`ALTER TABLE episodes ADD COLUMN ${column.ddl}`);
    }
  }

  /**
   * Masks secrets, then scans for hostile instructions: an unsafe lesson is kept with status `quarantined` for a
   * human to read but is never recalled. A new lesson that nearly matches an active one in the same category is
   * merged into it instead of adding a row. Re-recording an existing id is an upsert; the rowid stays stable, so the
   * update trigger refreshes the index in place.
   */
  recordEpisode(episode: Episode): RecordOutcome {
    const masked: Episode = {
      ...episode,
      triggerSignature: redactGateText(episode.triggerSignature),
      contextSummary: redactGateText(episode.contextSummary),
      failureReason: redactGateText(episode.failureReason),
      remedy: redactGateText(episode.remedy),
    };
    const scan = scanLessonText([masked.triggerSignature, masked.contextSummary, masked.failureReason, masked.remedy]);
    const status = scan.safe ? 'active' : 'quarantined';
    const isNew = this.db.prepare('SELECT 1 FROM episodes WHERE id = ?').get(masked.id) === undefined;
    const duplicateOf = scan.safe && isNew ? this.findNearDuplicate(masked) : undefined;
    if (duplicateOf !== undefined) {
      this.db.prepare('UPDATE episodes SET seen_count = seen_count + 1, last_used_at = @now WHERE id = @id').run({ id: duplicateOf, now: sqliteTime(this.now()) });
      return { status: 'merged', id: duplicateOf };
    }
    this.db
      .prepare(
        `INSERT INTO episodes (id, category, trigger_signature, context_summary, failure_reason, remedy, status, created_at)
         VALUES (@id, @category, @triggerSignature, @contextSummary, @failureReason, @remedy, @status, @now)
         ON CONFLICT(id) DO UPDATE SET
           category = excluded.category,
           trigger_signature = excluded.trigger_signature,
           context_summary = excluded.context_summary,
           failure_reason = excluded.failure_reason,
           remedy = excluded.remedy,
           status = excluded.status`,
      )
      .run({ ...masked, status, now: sqliteTime(this.now()) });
    if (scan.safe) return { status: 'stored', id: masked.id };
    logUnsafeLesson(this.logger ?? { warn: () => undefined }, { episodeId: masked.id, matched: scan.matched, action: 'quarantined' });
    return { status: 'quarantined', id: masked.id, matched: scan.matched };
  }

  /** Lowest rowid wins among near-duplicates, so the merge target does not depend on search ranking. */
  private findNearDuplicate(episode: Episode): string | undefined {
    const query = toFtsQuery(`${episode.failureReason} ${episode.remedy}`, 16);
    if (!query) return undefined;
    const candidates = this.db
      .prepare(
        `SELECT e.rowid, e.id, e.failure_reason AS failureReason, e.remedy
         FROM episodes_fts JOIN episodes e ON e.rowid = episodes_fts.rowid
         WHERE episodes_fts MATCH @query AND e.category = @category AND e.status = 'active'
         ORDER BY bm25(episodes_fts), e.rowid
         LIMIT @limit`,
      )
      .all({ query, category: episode.category, limit: DEDUPE_CANDIDATES }) as Pick<EpisodeRow, 'rowid' | 'id' | 'failureReason' | 'remedy'>[];
    const matches = candidates.filter((candidate) => isNearDuplicate(`${candidate.failureReason} ${candidate.remedy}`, `${episode.failureReason} ${episode.remedy}`));
    return matches.sort((a, b) => a.rowid - b.rowid)[0]?.id;
  }

  deleteEpisode(id: string): void {
    this.db.prepare('DELETE FROM episodes WHERE id = ?').run(id);
  }

  /**
   * Active lessons only, best match first, except that a lesson unused for `staleAfterDays` ranks after every fresher
   * match. Ties break on rowid, so the order is the same for the same data. Each lesson is scanned again on the way
   * out, which catches rows stored before the scanner existed; a hit is quarantined and skipped. Returned lessons
   * get their use count and last-used time bumped.
   */
  markHelped(ids: readonly string[]): void {
    const bump = this.db.prepare('UPDATE episodes SET helped_count = helped_count + 1 WHERE id = ?');
    for (const id of new Set(ids)) bump.run(id);
  }

  /** Status `retired` keeps the row for a person to read or reset, but recall only returns `active` lessons. */
  markMissed(ids: readonly string[]): void {
    const bump = this.db.prepare('UPDATE episodes SET missed_count = missed_count + 1 WHERE id = ?');
    const retire = this.db.prepare("UPDATE episodes SET status = 'retired' WHERE id = @id AND status = 'active' AND missed_count >= @misses AND helped_count <= missed_count");
    for (const id of new Set(ids)) {
      bump.run(id);
      if (retire.run({ id, misses: STALE_AFTER_MISSES }).changes > 0) this.logger?.warn({ episodeId: id }, 'lesson retired: runs given it kept being held');
    }
  }

  retrieveRelevantMemories(queryText: string, limit = 2): Episode[] {
    const query = toFtsQuery(queryText);
    if (!query) return [];
    const now = sqliteTime(this.now());
    const rows = this.db
      .prepare(
        `SELECT e.rowid, e.id, e.category, e.trigger_signature AS triggerSignature,
                e.context_summary AS contextSummary, e.failure_reason AS failureReason,
                e.remedy, e.created_at AS timestamp
         FROM episodes_fts
         JOIN episodes e ON e.rowid = episodes_fts.rowid
         WHERE episodes_fts MATCH @query AND e.status = 'active'
         ORDER BY (julianday(@now) - julianday(COALESCE(e.last_used_at, e.created_at))) > @staleDays, bm25(episodes_fts), e.rowid
         LIMIT @fetch`,
      )
      .all({ query, now, staleDays: this.staleAfterDays, fetch: limit + RECALL_HEADROOM }) as EpisodeRow[];
    const safe = rows.filter((row) => this.keepOnRecall(row)).slice(0, limit);
    const bump = this.db.prepare('UPDATE episodes SET use_count = use_count + 1, last_used_at = @now WHERE rowid = @rowid');
    for (const row of safe) bump.run({ now, rowid: row.rowid });
    return safe.map(({ rowid: _rowid, ...episode }) => episode);
  }

  private keepOnRecall(row: EpisodeRow): boolean {
    const scan = scanLessonText([row.triggerSignature, row.contextSummary, row.failureReason, row.remedy]);
    if (scan.safe) return true;
    this.db.prepare("UPDATE episodes SET status = 'quarantined' WHERE rowid = ?").run(row.rowid);
    logUnsafeLesson(this.logger ?? { warn: () => undefined }, { episodeId: row.id, matched: scan.matched, action: 'quarantined' });
    return false;
  }

  isHealthy(): boolean {
    const row = this.db.prepare('SELECT 1 AS ok').get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  close(): void {
    this.db.close();
  }
}
