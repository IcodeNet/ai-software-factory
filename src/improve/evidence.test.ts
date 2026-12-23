import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { SQLiteMemoryStore } from '../memory/sqlite-store';
import { copyIfWalWouldAddFiles, EvidenceFileError, header, readEvidence } from './evidence';

function tempDb(): string {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'improve-evidence-')), 'factory.db');
}

describe('readEvidence', () => {
  it('should read held and failed jobs in the window and lessons that keep missing when the file has them', () => {
    const file = tempDb();
    const ids = ['job-a', 'job-b', 'job-c'];
    const ledger = new SqliteJobLedger(file, { journalMode: 'DELETE', now: () => new Date('2026-12-10T00:00:00.000Z'), newId: () => ids.shift() ?? 'job-x' });
    ledger.recordFinished('ACME-1', { source: 'file', summary: 'Acme widget', payload: {} }, 'quarantined', 'held (AGENT_TIMED_OUT): agent run timed out');
    ledger.recordFinished('ACME-2', { source: 'file', summary: 'Acme widget', payload: {} }, 'done', 'pull request https://example.test/pr/1');
    ledger.reserveAeepDispatch({
      taskId: 'improve-reservation', fence: 1, payloadSha256: 'a'.repeat(64),
      key: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'improve-reservation', 1])).digest('hex'),
    });
    ledger.close();
    new SQLiteMemoryStore(file, { journalMode: 'DELETE' }).close();
    const db = new Database(file);
    db.prepare("INSERT INTO episodes (id, category, trigger_signature, context_summary, failure_reason, remedy, status, missed_count) VALUES ('lesson-1', 'verify', 't', 'c', 'f', 'r', 'retired', 3)").run();
    db.close();

    const evidence = readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');

    expect(evidence).toEqual({
      jobs: [{ id: 'job-a', key: 'ACME-1', state: 'quarantined', createdAt: '2026-12-10T00:00:00.000Z', result: 'held (AGENT_TIMED_OUT): agent run timed out' }],
      lessons: [{ id: 'lesson-1', category: 'verify', status: 'retired', helped: 0, missed: 3 }],
      notes: [],
    });
  });

  it('should keep reading failed jobs from a pre-reservation schema without migrating it', () => {
    const file = tempDb();
    const db = new Database(file);
    db.exec("CREATE TABLE job_ledger (id TEXT, job_key TEXT, state TEXT, created_at TEXT, result TEXT, last_error TEXT)");
    db.prepare("INSERT INTO job_ledger VALUES (?, ?, ?, ?, ?, ?)").run('old-job', 'ACME-1', 'failed', '2026-12-10T00:00:00.000Z', null, 'failed');
    db.close();
    const evidence = readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');
    expect(evidence.jobs).toEqual([{ id: 'old-job', key: 'ACME-1', state: 'failed', createdAt: '2026-12-10T00:00:00.000Z', lastError: 'failed' }]);
    const reader = new Database(file, { readonly: true });
    expect(reader.prepare("SELECT name FROM pragma_table_info('job_ledger') WHERE name = 'dispatch_key'").all()).toEqual([]);
    reader.close();
  });

  it('should return a note and create no file when the database is missing', () => {
    const file = tempDb();

    const evidence = readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');

    expect({ evidence, exists: fs.existsSync(file) }).toEqual({ evidence: { jobs: [], lessons: [], notes: [`no database file at ${file}; the gateway has not stored any runs there yet`] }, exists: false });
  });

  it('should add no table when the file has neither store', () => {
    const file = tempDb();
    new Database(file).close();

    const evidence = readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');
    const tables = new Database(file).prepare('SELECT name FROM sqlite_master').all();

    expect({ notes: evidence.notes.length, tables }).toEqual({ notes: 2, tables: [] });
  });

  it('should read a WAL database in place when the gateway has it open, as the timed report does', () => {
    const file = tempDb();
    const gateway = new SqliteJobLedger(file, { journalMode: 'WAL', now: () => new Date('2026-12-10T00:00:00.000Z'), newId: () => 'job-a' });
    gateway.recordFinished('ACME-1', { source: 'file', summary: 'Acme widget', payload: {} }, 'quarantined', 'held (AGENT_TIMED_OUT): agent run timed out');
    const copies = vi.spyOn(fs, 'mkdtempSync');

    const evidence = readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');
    copies.mockRestore();
    gateway.close();

    expect({ jobs: evidence.jobs.map((job) => job.id), copies: copies.mock.calls.length }).toEqual({ jobs: ['job-a'], copies: 0 });
  });

  it('should leave no -wal or -shm file next to a WAL database when the gateway is stopped', () => {
    const file = tempDb();
    new SqliteJobLedger(file, { journalMode: 'WAL' }).close();

    readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');

    expect(fs.readdirSync(path.dirname(file))).toEqual(['factory.db']);
  });

  it('should read a DELETE-mode database in place when it has no -wal file', () => {
    const file = tempDb();
    new SqliteJobLedger(file, { journalMode: 'DELETE' }).close();

    expect(copyIfWalWouldAddFiles(file, header(file))).toBeUndefined();
  });

  it('should throw an EvidenceFileError when the file is not a database', () => {
    const file = tempDb();
    fs.writeFileSync(file, 'Acme Widgets shopping list, not a database');

    expect(() => readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z')).toThrow(EvidenceFileError);
  });
});

describe('copyIfWalWouldAddFiles', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should remove the temporary folder when the copy fails', () => {
    const file = tempDb();
    new SqliteJobLedger(file, { journalMode: 'WAL' }).close();
    const made: string[] = [];
    const mkdtemp = fs.mkdtempSync.bind(fs);
    vi.spyOn(fs, 'mkdtempSync').mockImplementation((prefix: string) => {
      const dir = mkdtemp(prefix);
      made.push(dir);
      return dir;
    });
    vi.spyOn(fs, 'copyFileSync').mockImplementation(() => {
      throw new Error('disk full');
    });

    expect(() => copyIfWalWouldAddFiles(file, header(file))).toThrow('disk full');
    expect(made.map((dir) => fs.existsSync(dir))).toEqual([false]);
  });
});
