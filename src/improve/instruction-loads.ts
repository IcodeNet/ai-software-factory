import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Config } from '../config/env';
import { startPurgeTimer } from '../lib/purge-timer';
import type { Logger } from '../logging/logger';
import type { JournalMode } from '../memory/sqlite-store';
import type { PersonaRegistry } from '../ports/persona';
import { lessonIdsIn } from './persona-lessons';

/**
 * Additive only. One row per instruction file per gateway start: the time, the target, a hash of the bytes and the
 * markers found in it. Never file text, so the table holds nothing a person or a run wrote freely (ADR 0147).
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS instruction_loads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    loaded_at TEXT NOT NULL,
    target TEXT NOT NULL,
    sha256 TEXT NOT NULL,
    markers TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS instruction_loads_target ON instruction_loads (target, id);
`;

/** The definition's target name; a persona's is `persona:<id>`. */
export const DEFINITION_TARGET = 'factory.json';
export const personaTarget = (id: string) => `persona:${id}`;

/** One recorded load. `markers` are lesson ids for a persona, and `field=value` for each workflow field a rule may set. */
export interface InstructionLoad {
  loadedAt: string;
  target: string;
  sha256: string;
  markers: string[];
}

export type LoadToRecord = Omit<InstructionLoad, 'loadedAt'>;

interface LoadRow {
  loaded_at: string;
  target: string;
  sha256: string;
  markers: string;
}

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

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

  /** One start: every row gets the same time, in one transaction. */
  record(loads: readonly LoadToRecord[]): void {
    const at = this.now().toISOString();
    const insert = this.db.prepare('INSERT INTO instruction_loads (loaded_at, target, sha256, markers) VALUES (?, ?, ?, ?)');
    this.db.transaction(() => {
      for (const load of loads) insert.run(at, load.target, load.sha256, JSON.stringify(load.markers));
    })();
  }

  /** Oldest first, so the activation rule can walk them in order. */
  list(target?: string): InstructionLoad[] {
    const rows =
      target === undefined
        ? this.db.prepare<[], LoadRow>('SELECT loaded_at, target, sha256, markers FROM instruction_loads ORDER BY id').all()
        : this.db.prepare<[string], LoadRow>('SELECT loaded_at, target, sha256, markers FROM instruction_loads WHERE target = ? ORDER BY id').all(target);
    return rows.map((row) => ({ loadedAt: row.loaded_at, target: row.target, sha256: row.sha256, markers: parseMarkers(row.markers) }));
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

function parseMarkers(text: string): string[] {
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

/** The file each loaded persona came from: the project copy when it won, else the default. */
export function personaLoads(registry: Pick<PersonaRegistry, 'list' | 'originOf'>, dirs: { defaultsDir: string; projectDir?: string | undefined }): LoadToRecord[] {
  return registry.list().map((persona) => {
    const dir = registry.originOf(persona.id) === 'project' && dirs.projectDir !== undefined ? dirs.projectDir : dirs.defaultsDir;
    const bytes = fs.readFileSync(path.join(dir, `${persona.id}.md`));
    return { target: personaTarget(persona.id), sha256: sha256Of(bytes), markers: lessonIdsIn(bytes.toString('utf8')) };
  });
}

/** The workflow fields the improvement rules may set (ADR 0147 W1 and W2), read from the definition's JSON. */
const WORKFLOW_FIELDS = ['workflows.ticketToPr.plan.enabled', 'workflows.ticketToPr.plan.gate.expiryHours'] as const;

function fieldValue(value: unknown, field: string): unknown {
  return field.split('.').reduce<unknown>((current, key) => (typeof current === 'object' && current !== null && !Array.isArray(current) ? (current as Record<string, unknown>)[key] : undefined), value);
}

/** Only booleans and numbers are kept, so a marker never carries free text. */
export function definitionLoad(file: string): LoadToRecord {
  const bytes = fs.readFileSync(file);
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch {
    parsed = undefined;
  }
  const markers = WORKFLOW_FIELDS.flatMap((field) => {
    const value = fieldValue(parsed, field);
    return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)) ? [`${field}=${String(value)}`] : [];
  });
  return { target: DEFINITION_TARGET, sha256: sha256Of(bytes), markers };
}

export type Activation = { active: true; since: string } | { active: false };

/**
 * Pure: when a change to `target` became active, meaning the first start in the newest unbroken run of starts whose
 * row holds it. The newest row must hold it, or the change is not active now (it was never loaded, or was reverted).
 * Rows must be oldest first, as `list` returns them.
 */
export function activationOf(loads: readonly InstructionLoad[], target: string, holds: (load: InstructionLoad) => boolean): Activation {
  const rows = loads.filter((load) => load.target === target);
  let since: string | undefined;
  for (const row of rows) since = holds(row) ? (since ?? row.loadedAt) : undefined;
  return since === undefined ? { active: false } : { active: true, since };
}

export const holdsMarker = (marker: string) => (load: InstructionLoad) => load.markers.includes(marker);
export const holdsHash = (sha256: string) => (load: InstructionLoad) => load.sha256 === sha256;

export type InstructionLoadSettings = Pick<Config, 'IMPROVE_PROPOSE_TARGETS' | 'SQLITE_DB_PATH' | 'SQLITE_JOURNAL_MODE' | 'PERSONAS_DIR' | 'PERSONAS_PROJECT_DIR' | 'JOB_LEDGER_RETENTION_DAYS' | 'JOB_LEDGER_PURGE_HOURS'>;

/**
 * Records this start's instruction files, then purges, at start and every JOB_LEDGER_PURGE_HOURS. Off (no store, no
 * table, no write) unless IMPROVE_PROPOSE_TARGETS names a target. A failure is logged, never thrown: recording only
 * feeds later proposals, and a gateway must not stop for it.
 */
export function recordInstructionLoads(settings: InstructionLoadSettings, inputs: { personas?: Pick<PersonaRegistry, 'list' | 'originOf'> | undefined; definitionFile?: string | undefined }, logger: Logger): () => void {
  if (settings.IMPROVE_PROPOSE_TARGETS.length === 0) return () => undefined;
  let store: SqliteInstructionLoadStore;
  try {
    store = new SqliteInstructionLoadStore(settings.SQLITE_DB_PATH, { journalMode: settings.SQLITE_JOURNAL_MODE });
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'instruction loads not recorded: the database could not be opened');
    return () => undefined;
  }
  try {
    const personas = inputs.personas === undefined || settings.PERSONAS_DIR === undefined ? [] : personaLoads(inputs.personas, { defaultsDir: path.resolve(settings.PERSONAS_DIR), projectDir: settings.PERSONAS_PROJECT_DIR === undefined ? undefined : path.resolve(settings.PERSONAS_PROJECT_DIR) });
    const loads = [...personas, ...(inputs.definitionFile === undefined ? [] : [definitionLoad(inputs.definitionFile)])];
    store.record(loads);
    logger.info({ targets: loads.length }, 'instruction loads recorded');
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'instruction loads not recorded');
  }
  const purge = () => {
    const purged = store.purge(settings.JOB_LEDGER_RETENTION_DAYS);
    if (purged > 0) logger.info({ purged, retentionDays: settings.JOB_LEDGER_RETENTION_DAYS }, 'purged old instruction loads');
  };
  try {
    purge();
  } catch (error) {
    logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'instruction load purge failed');
  }
  const stopTimer = startPurgeTimer(settings.JOB_LEDGER_PURGE_HOURS, purge, logger, 'timed instruction load purge failed');
  return () => {
    stopTimer();
    store.close();
  };
}
