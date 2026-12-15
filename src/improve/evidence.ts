import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
}

const MAX_JOBS = 2000;
const MAX_LESSONS = 50;

interface JobRow {
  id: string;
  job_key: string;
  state: 'failed' | 'quarantined';
  created_at: string;
  result: string | null;
  last_error: string | null;
}

/**
 * Opened read-only, so a report never adds a table or a column. SQLite creates `-wal` and `-shm` files next to a WAL
 * database it opens, even read-only. They exist already while the gateway runs; when there is no `-wal` file (the
 * gateway is stopped) a temporary copy is read instead, so nothing new appears next to the gateway's file.
 */
export function readEvidence(dbPath: string, fromIso: string, toIso: string): Evidence {
  if (!fs.existsSync(dbPath)) return { jobs: [], lessons: [], notes: [`no database file at ${dbPath}; the gateway has not stored any runs there yet`] };
  const copyDir = fs.existsSync(`${dbPath}-wal`) ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'factory-evidence-'));
  const openPath = copyDir === undefined ? dbPath : path.join(copyDir, 'copy.db');
  if (copyDir !== undefined) fs.copyFileSync(dbPath, openPath);
  const db = new Database(openPath, { readonly: true, fileMustExist: true });
  try {
    const columns = (table: string) => new Set(db.prepare<[string], { name: string }>('SELECT name FROM pragma_table_info(?)').all(table).map((column) => column.name));
    const notes: string[] = [];
    const jobColumns = columns('job_ledger');
    let jobs: FailedJob[] = [];
    if (!jobColumns.has('result')) notes.push('the job ledger is missing or older than its result column, so no failed runs were read (JOB_LEDGER_ENABLED turns it on)');
    else
      jobs = db
        .prepare<[string, string, number], JobRow>(`SELECT id, job_key, state, created_at, result, last_error FROM job_ledger WHERE state IN ('failed', 'quarantined') AND created_at >= ? AND created_at <= ? ORDER BY created_at, id LIMIT ?`)
        .all(fromIso, toIso, MAX_JOBS)
        .map((row) => ({ id: row.id, key: row.job_key, state: row.state, createdAt: row.created_at, ...(row.result === null ? {} : { result: row.result }), ...(row.last_error === null ? {} : { lastError: row.last_error }) }));
    let lessons: LessonOutcome[] = [];
    if (!columns('episodes').has('missed_count')) notes.push('the lesson store is missing or older than its missed count, so no lesson outcomes were read');
    else
      lessons = db
        .prepare<[number], LessonOutcome>(`SELECT id, category, status, helped_count AS helped, missed_count AS missed FROM episodes WHERE missed_count > 0 AND (status = 'retired' OR missed_count > helped_count) ORDER BY missed_count DESC, id LIMIT ?`)
        .all(MAX_LESSONS);
    return { jobs, lessons, notes };
  } finally {
    db.close();
    if (copyDir !== undefined) fs.rmSync(copyDir, { recursive: true, force: true });
  }
}
