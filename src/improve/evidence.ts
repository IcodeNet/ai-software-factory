import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readInstructionLoads, type InstructionLoad } from './instruction-loads';

/** A job that ended failed or held, as the job ledger stored it (summary and payload are not read). */
export interface FailedJob {
  id: string;
  key: string;
  state: 'failed' | 'quarantined';
  createdAt: string;
  result?: string;
  lastError?: string;
}

/** A lesson whose runs were held more often than they were helped (ADR 0117); its text is not read. */
export interface LessonOutcome {
  id: string;
  category: string;
  status: string;
  helped: number;
  missed: number;
}

export interface Evidence {
  jobs: FailedJob[];
  lessons: LessonOutcome[];
  /** Why a source gave nothing: no file, no table, or a file from before the columns existed. */
  notes: string[];
  /** Only when asked for and the table exists: the gateway's record of the instruction files each start loaded (ADR 0147). */
  instructionLoads?: InstructionLoad[];
}

/** The most failed or held runs one read returns; a read that returns this many may have stopped early. */
export const MAX_JOBS = 2000;
const MAX_LESSONS = 50;

interface JobRow {
  id: string;
  job_key: string;
  state: 'failed' | 'quarantined';
  created_at: string;
  result: string | null;
  last_error: string | null;
}

/** Thrown when the file is not a SQLite database the report can read; the command turns it into a Problem. */
export class EvidenceFileError extends Error {
  constructor(readonly file: string, reason: string) {
    super(`${file} is not a SQLite database the factory can read (${reason})`);
    this.name = 'EvidenceFileError';
  }
}

const SQLITE_MAGIC = 'SQLite format 3\0';
/** Byte 18 of the header is the file format write version; 2 means WAL. */
const WAL_VERSION_BYTE = 18;

/** The first 100 bytes, the SQLite header; shorter for a tiny or empty file. */
export function header(file: string): Buffer {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(100);
    return buffer.subarray(0, fs.readSync(fd, buffer, 0, 100, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A temporary copy of a WAL database with no `-wal` file beside it (the gateway is stopped), or undefined to read in
 * place. SQLite makes `-wal` and `-shm` files next to a WAL database it opens, even read-only; while the gateway runs
 * they exist already, and a database in DELETE mode never gets them. The folder is removed if the copy fails.
 */
export function copyIfWalWouldAddFiles(dbPath: string, head: Buffer): string | undefined {
  if (head[WAL_VERSION_BYTE] !== 2 || fs.existsSync(`${dbPath}-wal`)) return undefined;
  const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-evidence-'));
  try {
    fs.copyFileSync(dbPath, path.join(copyDir, 'copy.db'));
    return copyDir;
  } catch (error) {
    fs.rmSync(copyDir, { recursive: true, force: true });
    throw error;
  }
}

/** Opened read-only, so a report never adds a table or a column; see copyIfWalWouldAddFiles for the side files. */
export function readEvidence(dbPath: string, fromIso: string, toIso: string, options: { instructionLoads?: boolean } = {}): Evidence {
  if (!fs.existsSync(dbPath)) return { jobs: [], lessons: [], notes: [`no database file at ${dbPath}; the gateway has not stored any runs there yet`] };
  const head = header(dbPath);
  if (head.length > 0 && (head.length < SQLITE_MAGIC.length || head.toString('latin1', 0, SQLITE_MAGIC.length) !== SQLITE_MAGIC)) throw new EvidenceFileError(dbPath, 'it does not start with the SQLite header');
  const copyDir = copyIfWalWouldAddFiles(dbPath, head);
  const openPath = copyDir === undefined ? dbPath : path.join(copyDir, 'copy.db');
  let db: Database.Database;
  try {
    db = new Database(openPath, { readonly: true, fileMustExist: true });
  } catch (error) {
    if (copyDir !== undefined) fs.rmSync(copyDir, { recursive: true, force: true });
    throw new EvidenceFileError(dbPath, error instanceof Error ? error.message : 'could not open it');
  }
  try {
    const columns = (table: string) => new Set(db.prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)').all(table).map((column) => column.name));
    const notes: string[] = [];
    const jobColumns = columns('job_ledger');
    let jobs: FailedJob[] = [];
    if (!jobColumns.has('result')) notes.push('the job ledger is missing or older than its result column, so no failed runs were read (JOB_LEDGER_ENABLED turns it on)');
    else
      jobs = db
        .prepare<[string, string, number], JobRow>(`SELECT id, job_key, state, created_at, result, last_error FROM job_ledger WHERE state IN ('failed', 'quarantined')${jobColumns.has('dispatch_key') ? ' AND dispatch_key IS NULL' : ''} AND created_at >= ? AND created_at <= ? ORDER BY created_at, id LIMIT ?`)
        .all(fromIso, toIso, MAX_JOBS)
        .map((row) => ({ id: row.id, key: row.job_key, state: row.state, createdAt: row.created_at, ...(row.result === null ? {} : { result: row.result }), ...(row.last_error === null ? {} : { lastError: row.last_error }) }));
    let lessons: LessonOutcome[] = [];
    if (!columns('episodes').has('missed_count')) notes.push('the lesson store is missing or older than its missed count, so no lesson outcomes were read');
    else
      lessons = db
        .prepare<[number], LessonOutcome>(`SELECT id, category, status, helped_count AS helped, missed_count AS missed FROM episodes WHERE missed_count > 0 AND (status = 'retired' OR missed_count > helped_count) ORDER BY missed_count DESC, id LIMIT ?`)
        .all(MAX_LESSONS);
    const loads = options.instructionLoads === true ? readInstructionLoads(db) : undefined;
    return { jobs, lessons, notes, ...(loads === undefined ? {} : { instructionLoads: loads }) };
  } catch (error) {
    if (error instanceof Database.SqliteError) throw new EvidenceFileError(dbPath, error.code);
    throw error;
  } finally {
    db.close();
    if (copyDir !== undefined) fs.rmSync(copyDir, { recursive: true, force: true });
  }
}
