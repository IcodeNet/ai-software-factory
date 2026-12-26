import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/env';
import { startPurgeTimer } from '../lib/purge-timer';
import type { Logger } from '../logging/logger';
import type { JournalMode } from '../memory/sqlite-store';
import type { PersonaRegistry } from '../ports/persona';
import { lessonIdsIn } from './persona-lessons';

/**
 * Additive only. Each gateway start writes one row per target it has ever seen, all under one start id in one
 * transaction: what it loaded (a hash of the bytes and the markers found in them), or that the target was absent.
 * Never file text, so the table holds nothing a person or a run wrote freely (ADR 0147).
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS instruction_loads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    start_id TEXT NOT NULL,
    loaded_at TEXT NOT NULL,
    target TEXT NOT NULL,
    present INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    markers TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS instruction_loads_target ON instruction_loads (target, id);
`;

/** The definition's target name; a persona's is `persona:<id>`. */
export const DEFINITION_TARGET = 'factory.json';
export const personaTarget = (id: string) => `persona:${id}`;

/** What one start loaded for one target. `markers` are lesson ids for a persona, and `field=value` for each workflow field a rule may set. */
export interface LoadToRecord {
  target: string;
  sha256: string;
  markers: string[];
}

/** One recorded row. An absent row (`present: false`) has an empty hash and no markers, and never holds a change. */
export interface InstructionLoad extends LoadToRecord {
  startId: string;
  loadedAt: string;
  present: boolean;
}

interface LoadRow {
  start_id: string;
  loaded_at: string;
  target: string;
  present: number;
  sha256: string;
  markers: string;
}

export class SqliteInstructionLoadStore {
  private readonly db: Database.Database;
  private readonly now: () => Date;

  constructor(dbPath: string, options: { journalMode?: JournalMode; now?: () => Date } = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.now = options.now ?? (() => new Date());
  }

  /**
   * One start, complete or not at all: one transaction writes every loaded target, plus an absent row for each target
   * an earlier start recorded that this one did not load, so a run of starts holding a change is broken by its absence.
   */
  recordStart(loads: readonly LoadToRecord[]): string {
    const startId = randomUUID();
    const at = this.now().toISOString();
    const insert = this.db.prepare('INSERT INTO instruction_loads (start_id, loaded_at, target, present, sha256, markers) VALUES (?, ?, ?, ?, ?, ?)');
    this.db.transaction(() => {
      const loaded = new Set(loads.map((load) => load.target));
      const known = this.db.prepare<[], { target: string }>('SELECT DISTINCT target FROM instruction_loads ORDER BY target').all().map((row) => row.target);
      for (const load of loads) insert.run(startId, at, load.target, 1, load.sha256, JSON.stringify(load.markers));
      for (const target of known.filter((name) => !loaded.has(name))) insert.run(startId, at, target, 0, '', '[]');
    })();
    return startId;
  }

  /** Removes one start's rows, for a start that turned out not to run (its listener failed). */
  forgetStart(startId: string): number {
    return this.db.prepare<[string]>('DELETE FROM instruction_loads WHERE start_id = ?').run(startId).changes;
  }

  /** Oldest first, so the activation rule can walk them in order. */
  list(target?: string): InstructionLoad[] {
    const columns = 'start_id, loaded_at, target, present, sha256, markers';
    const rows =
      target === undefined
        ? this.db.prepare<[], LoadRow>(`SELECT ${columns} FROM instruction_loads ORDER BY id`).all()
        : this.db.prepare<[string], LoadRow>(`SELECT ${columns} FROM instruction_loads WHERE target = ? ORDER BY id`).all(target);
    return rows.map(toLoad);
  }

  /** Rows older than the retention go, but the newest row per target stays, so a long-standing change keeps its activation. */
  purge(retentionDays: number): number {
    const cutoff = new Date(this.now().getTime() - retentionDays * 86_400_000).toISOString();
    return this.db.prepare<[string]>('DELETE FROM instruction_loads WHERE loaded_at < ? AND id NOT IN (SELECT MAX(id) FROM instruction_loads GROUP BY target)').run(cutoff).changes;
  }

  close(): void {
    this.db.close();
  }
}

const toLoad = (row: LoadRow): InstructionLoad => ({ startId: row.start_id, loadedAt: row.loaded_at, target: row.target, present: row.present === 1, sha256: row.sha256, markers: parseMarkers(row.markers) });

/** Every row, oldest first, from a connection the caller opened (the report opens it read-only); undefined when the table is not there. */
export function readInstructionLoads(db: Database.Database): InstructionLoad[] | undefined {
  const exists = db.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'instruction_loads'").get();
  if (exists === undefined) return undefined;
  return db.prepare<[], LoadRow>('SELECT start_id, loaded_at, target, present, sha256, markers FROM instruction_loads ORDER BY id').all().map(toLoad);
}

function parseMarkers(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** The personas the registry loaded, described from what it parsed: the hash it took of the bytes and the instructions it holds. */
export function personaLoads(registry: Pick<PersonaRegistry, 'list'> & { fileSha256Of(id: string): string | undefined }): LoadToRecord[] {
  return registry.list().map((persona) => ({ target: personaTarget(persona.id), sha256: registry.fileSha256Of(persona.id) ?? '', markers: lessonIdsIn(persona.prompt) }));
}

/** The workflow fields the improvement rules may set (ADR 0147 W1 and W2). */
const WORKFLOW_FIELDS = ['workflows.ticketToPr.plan.enabled', 'workflows.ticketToPr.plan.gate.expiryHours'] as const;

function fieldValue(value: unknown, field: string): unknown {
  return field.split('.').reduce<unknown>((current, key) => (typeof current === 'object' && current !== null && !Array.isArray(current) ? (current as Record<string, unknown>)[key] : undefined), value);
}

/** The definition as the gateway parsed it, with the hash of the bytes it read. Only booleans and numbers become markers, so a marker never carries free text. */
export function definitionLoad(loaded: { definition: unknown; sha256: string }): LoadToRecord {
  const markers = WORKFLOW_FIELDS.flatMap((field) => {
    const value = fieldValue(loaded.definition, field);
    return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ? [`${field}=${String(value)}`] : [];
  });
  return { target: DEFINITION_TARGET, sha256: loaded.sha256, markers };
}

export type Activation = { active: true; since: string } | { active: false };

/**
 * Pure: when a change to `target` became active, meaning the first start in the newest unbroken run of starts whose
 * row holds it. An absent row never holds a change, so it breaks the run. The newest row must hold it, or the change
 * is not active now. Rows must be oldest first, as `list` returns them. A start that wrote no row at all (the setting
 * was off, or recording failed) cannot be seen here, so it does not break the run (ADR 0147, step 3a).
 */
export function activationOf(loads: readonly InstructionLoad[], target: string, holds: (load: InstructionLoad) => boolean): Activation {
  let since: string | undefined;
  for (const row of loads) {
    if (row.target === target) since = row.present && holds(row) ? (since ?? row.loadedAt) : undefined;
  }
  return since === undefined ? { active: false } : { active: true, since };
}

export const holdsMarker = (marker: string) => (load: InstructionLoad) => load.markers.includes(marker);
export const holdsHash = (sha256: string) => (load: InstructionLoad) => load.sha256 === sha256;

export type InstructionLoadSettings = Pick<Config, 'IMPROVE_PROPOSE_TARGETS' | 'SQLITE_DB_PATH' | 'SQLITE_JOURNAL_MODE' | 'JOB_LEDGER_RETENTION_DAYS' | 'JOB_LEDGER_PURGE_HOURS'>;

export interface InstructionLoadInputs {
  personas?: (Pick<PersonaRegistry, 'list'> & { fileSha256Of(id: string): string | undefined }) | undefined;
  definition?: { definition: unknown; sha256: string } | undefined;
}

export interface InstructionLoadRecorder {
  /** Call once the listener is up, so a start that never ran writes nothing. */
  record(): void;
  /** Call when the listener fails after `record`, so that start's rows are removed. */
  forget(): void;
  stop(): void;
}

const reasonOf = (error: unknown) => ({ reason: error instanceof Error ? error.message : 'unknown' });

/**
 * Off (no store, no table, no write) unless IMPROVE_PROPOSE_TARGETS names a target. `record` writes this start's rows,
 * then purges, and purges again every JOB_LEDGER_PURGE_HOURS. A failure is logged, never thrown: recording only feeds
 * later proposals, and a gateway must not stop for it.
 */
export function instructionLoadRecorder(settings: InstructionLoadSettings, inputs: InstructionLoadInputs, logger: Logger): InstructionLoadRecorder {
  const off = { record: () => undefined, forget: () => undefined, stop: () => undefined };
  if (settings.IMPROVE_PROPOSE_TARGETS.length === 0) return off;
  let store: SqliteInstructionLoadStore | undefined;
  let startId: string | undefined;
  let stopTimer = () => undefined as void;
  const purge = () => {
    const purged = store?.purge(settings.JOB_LEDGER_RETENTION_DAYS) ?? 0;
    if (purged > 0) logger.info({ purged, retentionDays: settings.JOB_LEDGER_RETENTION_DAYS }, 'purged old instruction loads');
  };
  return {
    record: () => {
      if (store !== undefined) return;
      try {
        store = new SqliteInstructionLoadStore(settings.SQLITE_DB_PATH, { journalMode: settings.SQLITE_JOURNAL_MODE });
        const loads = [...(inputs.personas === undefined ? [] : personaLoads(inputs.personas)), ...(inputs.definition === undefined ? [] : [definitionLoad(inputs.definition)])];
        startId = store.recordStart(loads);
        logger.info({ targets: loads.length }, 'instruction loads recorded');
        purge();
      } catch (error) {
        logger.warn(reasonOf(error), 'instruction loads not recorded');
      }
      stopTimer = startPurgeTimer(settings.JOB_LEDGER_PURGE_HOURS, purge, logger, 'timed instruction load purge failed');
    },
    forget: () => {
      try {
        if (startId !== undefined) store?.forgetStart(startId);
      } catch (error) {
        logger.warn(reasonOf(error), 'instruction loads of a failed start not removed');
      }
    },
    stop: () => {
      stopTimer();
      store?.close();
    },
  };
}
