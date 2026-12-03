import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Logger } from '../logging/logger';
import type { JournalMode } from '../memory/sqlite-store';
import { runEventSchema, type EventSink, type RunEvent, type RunEventInput, type RunEventReader, type RunStatus, type RunSummary } from '../ports/run-event';
import { redactPayload } from './redact';

/** Additive only: a later version adds tables or nullable columns, never renames or drops, so old files keep opening. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS run_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL,
    run_id TEXT NOT NULL,
    workflow TEXT NOT NULL,
    step TEXT,
    outcome TEXT,
    timestamp TEXT NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_events_run_id ON run_events (run_id, seq);
  CREATE INDEX IF NOT EXISTS run_events_timestamp ON run_events (timestamp);
`;

interface EventRow {
  seq: number;
  id: string;
  type: RunEvent['type'];
  run_id: string;
  workflow: string;
  step: string | null;
  outcome: RunEvent['outcome'] | null;
  timestamp: string;
  payload: string;
}

interface SummaryRow {
  run_id: string;
  workflow: string;
  started_at: string;
  last_event_at: string;
  event_count: number;
  last_type: RunEvent['type'];
  last_outcome: RunEvent['outcome'] | null;
}

export interface EventLogOptions {
  journalMode?: JournalMode;
  now?: () => Date;
  newId?: () => string;
}

const SUMMARY_SELECT = `
  SELECT e.run_id, first.workflow, first.timestamp AS started_at, last.timestamp AS last_event_at,
         e.event_count, last.type AS last_type, last.outcome AS last_outcome
  FROM (SELECT run_id, MIN(seq) AS first_seq, MAX(seq) AS last_seq, COUNT(*) AS event_count FROM run_events GROUP BY run_id) e
  JOIN run_events first ON first.seq = e.first_seq
  JOIN run_events last ON last.seq = e.last_seq`;

function toEvent(row: EventRow): RunEvent {
  return {
    seq: row.seq,
    id: row.id,
    type: row.type,
    runId: row.run_id,
    workflow: row.workflow,
    ...(row.step === null ? {} : { step: row.step }),
    ...(row.outcome === null ? {} : { outcome: row.outcome }),
    timestamp: row.timestamp,
    payload: JSON.parse(row.payload) as RunEvent['payload'],
  };
}

function statusOf(row: SummaryRow): RunStatus {
  if (row.last_type === 'run.finished') return row.last_outcome ?? 'failed';
  return row.last_type === 'gate.waiting' ? 'waiting' : 'running';
}

function toSummary(row: SummaryRow): RunSummary {
  return { runId: row.run_id, workflow: row.workflow, status: statusOf(row), startedAt: row.started_at, lastEventAt: row.last_event_at, eventCount: row.event_count };
}

/** The run-event store. Writes go through emit only; everything else reads. */
export class SqliteEventLog implements EventSink, RunEventReader {
  private readonly db: Database.Database;
  private readonly listeners = new Set<(event: RunEvent) => void>();
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(
    dbPath: string,
    private readonly logger: Logger,
    options: EventLogOptions = {},
  ) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => `evt-${randomUUID()}`);
  }

  /** The payload is redacted before the schema check, so nothing unredacted reaches the file or a listener. */
  emit(input: RunEventInput): void {
    const candidate = {
      id: input.id ?? this.newId(),
      type: input.type,
      runId: input.runId,
      workflow: input.workflow,
      step: input.step,
      outcome: input.outcome,
      timestamp: input.timestamp ?? this.now().toISOString(),
      payload: redactPayload(input.payload),
    };
    const checked = runEventSchema.safeParse(candidate);
    if (!checked.success) {
      this.logger.warn({ eventType: input.type, issues: checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) }, 'run event rejected');
      return;
    }
    let stored: RunEvent;
    try {
      const event = checked.data;
      const result = this.db
        .prepare('INSERT INTO run_events (id, type, run_id, workflow, step, outcome, timestamp, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(event.id, event.type, event.runId, event.workflow, event.step ?? null, event.outcome ?? null, event.timestamp, JSON.stringify(event.payload));
      stored = { seq: Number(result.lastInsertRowid), ...event };
    } catch (error) {
      this.logger.warn({ eventType: input.type, reason: error instanceof Error ? error.message : 'unknown' }, 'run event not stored');
      return;
    }
    for (const listener of this.listeners) {
      try {
        listener(stored);
      } catch (error) {
        this.logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'run event listener failed');
      }
    }
  }

  since(afterSeq: number, limit: number): RunEvent[] {
    return this.db.prepare<[number, number], EventRow>('SELECT * FROM run_events WHERE seq > ? ORDER BY seq LIMIT ?').all(afterSeq, limit).map(toEvent);
  }

  listRuns(limit: number): RunSummary[] {
    return this.db.prepare<[number], SummaryRow>(`${SUMMARY_SELECT} ORDER BY e.last_seq DESC LIMIT ?`).all(limit).map(toSummary);
  }

  getRun(runId: string): { summary: RunSummary; events: RunEvent[] } | undefined {
    const summary = this.db.prepare<[string], SummaryRow>(`${SUMMARY_SELECT} WHERE e.run_id = ?`).get(runId);
    if (!summary) return undefined;
    const events = this.db.prepare<[string], EventRow>('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq').all(runId).map(toEvent);
    return { summary: toSummary(summary), events };
  }

  /** Every event of each run that has an event from `fromIso` to `toIso`, oldest first; past `limit`, the newest `limit` are kept. */
  runsTouchedBetween(fromIso: string, toIso: string, limit: number): RunEvent[] {
    return this.db
      .prepare<[string, string, number], EventRow>('SELECT * FROM run_events WHERE run_id IN (SELECT DISTINCT run_id FROM run_events WHERE timestamp >= ? AND timestamp <= ?) ORDER BY seq DESC LIMIT ?')
      .all(fromIso, toIso, limit)
      .reverse()
      .map(toEvent);
  }

  subscribe(listener: (event: RunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Deletes events older than the cutoff and returns how many went. Timestamps are UTC ISO strings, so text order is time order. */
  purgeOlderThan(cutoff: Date): number {
    return this.db.prepare('DELETE FROM run_events WHERE timestamp < ?').run(cutoff.toISOString()).changes;
  }

  purgeExpired(retentionDays: number): number {
    return this.purgeOlderThan(new Date(this.now().getTime() - retentionDays * 86_400_000));
  }

  isHealthy(): boolean {
    return this.db.prepare<[], { ok: number }>('SELECT 1 AS ok').get()?.ok === 1;
  }

  close(): void {
    this.listeners.clear();
    this.db.close();
  }
}
