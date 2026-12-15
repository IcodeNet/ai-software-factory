import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { SQLiteMemoryStore } from '../memory/sqlite-store';
import { readEvidence } from './evidence';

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

  it('should leave no -wal or -shm file next to a WAL database when the gateway is stopped', () => {
    const file = tempDb();
    new SqliteJobLedger(file, { journalMode: 'WAL' }).close();

    readEvidence(file, '2026-12-01T00:00:00.000Z', '2026-12-15T00:00:00.000Z');

    expect(fs.readdirSync(path.dirname(file))).toEqual(['factory.db']);
  });
});
