import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { startPurgeTimer } from '../lib/purge-timer';
import type { Logger } from '../logging/logger';
import type { JournalMode } from '../memory/sqlite-store';
import { maskSignalText } from './privacy';

/**
 * Additive only, like the gate and run-event tables, so an older database file opens without a migration step.
 * Signals hold masked excerpts and are purged by age; the audit table is append-only and holds ids and counts only.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS risk_signals (
    project TEXT NOT NULL,
    id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    collected_at TEXT NOT NULL,
    PRIMARY KEY (project, id)
  );
  CREATE INDEX IF NOT EXISTS risk_signals_collected ON risk_signals (collected_at);
  CREATE TABLE IF NOT EXISTS risk_audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    who TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    action TEXT NOT NULL,
    subject TEXT NOT NULL,
    detail TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS risk_audit_correlation ON risk_audit (correlation_id, seq);
  CREATE TRIGGER IF NOT EXISTS risk_audit_no_update BEFORE UPDATE ON risk_audit BEGIN SELECT RAISE(ABORT, 'risk_audit is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS risk_audit_no_delete BEFORE DELETE ON risk_audit BEGIN SELECT RAISE(ABORT, 'risk_audit is append-only'); END;
`;

export const DEFAULT_RISK_RETENTION_DAYS = 30;

const DAY_MS = 86_400_000;
const MAX_TITLE_CHARS = 200;
const MAX_DETAIL_CHARS = 500;

/** One collected item after masking. Nothing else from the source is kept. */
export interface StoredSignal {
  id: string;
  project: string;
  correlationId: string;
  source: string;
  title: string;
  excerpt: string;
  collectedAt: string;
}

/** Workflow events the gate audit log has no decision kind for; `confirm` records the ticket-count answer. */
export type RiskAuditAction = 'scan' | 'score' | 'draft' | 'confirm' | 'create' | 'create_failed' | 'purge';

export interface RiskAuditEntry {
  when: string;
  who: string;
  correlationId: string;
  action: RiskAuditAction;
  /** A signal id, draft id, ticket ref or project; never message text. */
  subject: string;
  detail: string;
}

interface SignalRow {
  id: string;
  project: string;
  correlation_id: string;
  source: string;
  title: string;
  excerpt: string;
  collected_at: string;
}

interface AuditRow {
  at: string;
  who: string;
  correlation_id: string;
  action: RiskAuditAction;
  subject: string;
  detail: string;
}

export interface RiskStoreOptions {
  journalMode?: JournalMode;
  now?: () => Date;
}

/** Collected signals and the risk audit trail, in the same SQLite file as gates and lessons. */
export class RiskSignalStore {
  private readonly db: Database.Database;
  private readonly now: () => Date;

  constructor(dbPath: string, options: RiskStoreOptions = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.now = options.now ?? (() => new Date());
  }

  /** Masks again on write, so a caller that forgot to mask still cannot store raw text. A repeat id is ignored. */
  save(signals: readonly StoredSignal[]): number {
    const insert = this.db.prepare('INSERT OR IGNORE INTO risk_signals (project, id, correlation_id, source, title, excerpt, collected_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    return this.db.transaction(() => signals.reduce((count, signal) => count + insert.run(signal.project, signal.id, signal.correlationId, signal.source, maskSignalText(signal.title).slice(0, MAX_TITLE_CHARS), maskSignalText(signal.excerpt), signal.collectedAt).changes, 0))();
  }

  list(project: string): StoredSignal[] {
    return this.db
      .prepare<[string], SignalRow>('SELECT id, project, correlation_id, source, title, excerpt, collected_at FROM risk_signals WHERE project = ? ORDER BY collected_at, id')
      .all(project)
      .map((row) => ({ id: row.id, project: row.project, correlationId: row.correlation_id, source: row.source, title: row.title, excerpt: row.excerpt, collectedAt: row.collected_at }));
  }

  count(): number {
    return this.db.prepare<[], { total: number }>('SELECT COUNT(*) AS total FROM risk_signals').get()?.total ?? 0;
  }

  /** Deletes signals collected before `now - days` and writes one audit entry with the count, even when it is 0. */
  purgeOlderThan(days: number): number {
    if (!(Number.isInteger(days) && days > 0)) throw new RangeError('retention days must be a positive whole number');
    const cutoff = new Date(this.now().getTime() - days * DAY_MS).toISOString();
    return this.db.transaction(() => {
      const removed = this.db.prepare('DELETE FROM risk_signals WHERE collected_at < ?').run(cutoff).changes;
      this.appendAudit({ who: 'system', correlationId: 'retention', action: 'purge', subject: 'risk_signals', detail: `removed ${removed} signal(s) collected before ${cutoff} (retention ${days} day(s))` });
      return removed;
    })();
  }

  appendAudit(entry: Omit<RiskAuditEntry, 'when'>): void {
    this.db
      .prepare('INSERT INTO risk_audit (at, who, correlation_id, action, subject, detail) VALUES (?, ?, ?, ?, ?, ?)')
      .run(this.now().toISOString(), entry.who, entry.correlationId, entry.action, entry.subject, maskSignalText(entry.detail).slice(0, MAX_DETAIL_CHARS));
  }

  audit(correlationId?: string): RiskAuditEntry[] {
    const rows =
      correlationId === undefined
        ? this.db.prepare<[], AuditRow>('SELECT at, who, correlation_id, action, subject, detail FROM risk_audit ORDER BY seq').all()
        : this.db.prepare<[string], AuditRow>('SELECT at, who, correlation_id, action, subject, detail FROM risk_audit WHERE correlation_id = ? ORDER BY seq').all(correlationId);
    return rows.map((row) => ({ when: row.at, who: row.who, correlationId: row.correlation_id, action: row.action, subject: row.subject, detail: row.detail }));
  }

  close(): void {
    this.db.close();
  }
}

export interface PurgeLogger {
  info(fields: Record<string, unknown>, message: string): void;
}

/** Retention is on by default, so leaving the setting unset still purges at 30 days. */
export function purgeExpiredSignals(store: Pick<RiskSignalStore, 'purgeOlderThan'>, retentionDays: number, logger: PurgeLogger): number {
  const removed = store.purgeOlderThan(retentionDays);
  logger.info({ removed, retentionDays }, 'risk signal retention purge complete');
  return removed;
}

/**
 * Purges expired signals now, then every `purgeHours` hours on an unref'd timer; 0 purges at startup only. A failed
 * tick is logged at warn and the next tick runs (ADR 0050 note). Returns a stop function that is safe to call twice.
 */
export function startSignalPurge(store: Pick<RiskSignalStore, 'purgeOlderThan'>, retentionDays: number, purgeHours: number, logger: Logger): () => void {
  const purge = () => void purgeExpiredSignals(store, retentionDays, logger);
  purge();
  return startPurgeTimer(purgeHours, purge, logger, 'timed risk signal purge failed');
}
