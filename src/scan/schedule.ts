import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import type { JournalMode } from '../memory/sqlite-store';
import { SCAN_DIMENSIONS, type ScanDimension } from '../ports/scanner';

export const INTERVALS = ['hourly', 'daily', 'weekly', 'monthly'] as const;
export type Interval = (typeof INTERVALS)[number];

const HOUR_MS = 60 * 60 * 1000;
export const INTERVAL_MS: Record<Interval, number> = { hourly: HOUR_MS, daily: 24 * HOUR_MS, weekly: 7 * 24 * HOUR_MS, monthly: 30 * 24 * HOUR_MS };

export interface ScheduleEntry {
  dimension: ScanDimension;
  interval: Interval;
}

/**
 * Reads `testing=weekly,security=daily`. A bad entry is an error that names it, so a typo is found at start-up
 * and not weeks later when a scan never ran. Each dimension may appear once.
 */
export function parseSchedule(text: string): { entries: ScheduleEntry[]; errors: string[] } {
  const entries: ScheduleEntry[] = [];
  const errors: string[] = [];
  for (const raw of text.split(',')) {
    const part = raw.trim();
    if (part === '') continue;
    const [dimension, interval, ...extra] = part.split('=').map((piece) => piece.trim());
    const knownDimension = SCAN_DIMENSIONS.find((candidate) => candidate === dimension);
    const knownInterval = INTERVALS.find((candidate) => candidate === interval);
    if (extra.length > 0 || knownDimension === undefined) errors.push(`"${part}": the part before = must be one of ${SCAN_DIMENSIONS.join(', ')}`);
    else if (knownInterval === undefined) errors.push(`"${part}": the part after = must be one of ${INTERVALS.join(', ')}`);
    else if (entries.some((entry) => entry.dimension === knownDimension)) errors.push(`"${part}": ${knownDimension} is listed twice`);
    else entries.push({ dimension: knownDimension, interval: knownInterval });
  }
  return { entries, errors };
}

/** Due when it never ran, or a whole interval has passed since the last run started. A clock that went backwards is never due. */
export function isDue(lastRunMs: number | undefined, interval: Interval, nowMs: number): boolean {
  if (lastRunMs === undefined) return true;
  return nowMs - lastRunMs >= INTERVAL_MS[interval];
}

export interface ScanRunRecord {
  id: string;
  dimension: ScanDimension;
  scannerId: string;
  startedAt: string;
  finishedAt?: string;
  status: 'running' | 'done' | 'failed';
  dryRun: boolean;
  findings: number;
  ticketsCreated: number;
  heldBack: number;
  duplicates: number;
  error?: string;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS scan_runs (
    id TEXT PRIMARY KEY,
    dimension TEXT NOT NULL,
    scanner_id TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    status TEXT NOT NULL,
    dry_run INTEGER NOT NULL,
    findings INTEGER NOT NULL DEFAULT 0,
    tickets_created INTEGER NOT NULL DEFAULT 0,
    held_back INTEGER NOT NULL DEFAULT 0,
    duplicates INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS scan_runs_dimension ON scan_runs (dimension, started_at);
`;

interface Row {
  id: string;
  dimension: ScanDimension;
  scanner_id: string;
  started_at: string;
  finished_at: string | null;
  status: ScanRunRecord['status'];
  dry_run: number;
  findings: number;
  tickets_created: number;
  held_back: number;
  duplicates: number;
  error: string | null;
}

function toRecord(row: Row): ScanRunRecord {
  return {
    id: row.id,
    dimension: row.dimension,
    scannerId: row.scanner_id,
    startedAt: row.started_at,
    status: row.status,
    dryRun: row.dry_run === 1,
    findings: row.findings,
    ticketsCreated: row.tickets_created,
    heldBack: row.held_back,
    duplicates: row.duplicates,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.error === null ? {} : { error: row.error }),
  };
}

export interface ScanRunStoreOptions {
  journalMode?: JournalMode;
  now?: () => Date;
}

/** Additive table in the shared SQLite file. A run is recorded as `running` first, so a crash leaves a trace and a restart does not start it again at once. */
export class ScanRunStore {
  private readonly db: Database.Database;
  private readonly now: () => Date;

  constructor(dbPath: string, options: ScanRunStoreOptions = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.now = options.now ?? (() => new Date());
  }

  start(id: string, dimension: ScanDimension, scannerId: string, dryRun: boolean): void {
    this.db.prepare('INSERT INTO scan_runs (id, dimension, scanner_id, started_at, status, dry_run) VALUES (?, ?, ?, ?, ?, ?)').run(id, dimension, scannerId, this.now().toISOString(), 'running', dryRun ? 1 : 0);
  }

  finish(id: string, result: { status: 'done' | 'failed'; findings?: number; ticketsCreated?: number; heldBack?: number; duplicates?: number; error?: string }): void {
    this.db
      .prepare('UPDATE scan_runs SET finished_at = ?, status = ?, findings = ?, tickets_created = ?, held_back = ?, duplicates = ?, error = ? WHERE id = ?')
      .run(this.now().toISOString(), result.status, result.findings ?? 0, result.ticketsCreated ?? 0, result.heldBack ?? 0, result.duplicates ?? 0, result.error ?? null, id);
  }

  /** When the last run of this dimension started, whatever its outcome, so a failing scanner is not retried every minute. */
  lastStartMs(dimension: ScanDimension): number | undefined {
    const row = this.db.prepare<[string], { started_at: string }>('SELECT started_at FROM scan_runs WHERE dimension = ? ORDER BY started_at DESC LIMIT 1').get(dimension);
    return row === undefined ? undefined : Date.parse(row.started_at);
  }

  recent(limit: number): ScanRunRecord[] {
    return this.db.prepare<[number], Row>('SELECT * FROM scan_runs ORDER BY started_at DESC, id DESC LIMIT ?').all(limit).map(toRecord);
  }

  /** A run left `running` by a crash is marked failed, so it does not look alive forever. */
  failInterrupted(): number {
    return this.db.prepare("UPDATE scan_runs SET status = 'failed', finished_at = ?, error = 'interrupted before it finished' WHERE status = 'running'").run(this.now().toISOString()).changes;
  }

  close(): void {
    this.db.close();
  }
}
