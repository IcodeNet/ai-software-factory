import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildInbox } from '../inbox/inbox';
import { SqliteJobLedger } from './job-ledger';
import { recordResumedRun } from './resumed-run';

const ITEM = { id: 'ACME-7', title: 'Add greet helper', description: 'Say hello', acceptanceCriteria: 'greet() returns hello' };
const HELD_AT = new Date('2026-12-01T09:00:00.000Z');
const RESUMED_AT = new Date('2026-12-02T10:00:00.000Z');
const OPTIONS = { now: () => RESUMED_AT, newId: () => 'job-resumed' };
const DELIVERED = { status: 'pr_created', ticketId: 'ACME-7', attempts: 1, pullRequest: 'https://git.example.test/acme/widgets/pull/9' };
const HELD_AGAIN = { status: 'quarantined', ticketId: 'ACME-7', attempts: 3, branch: 'quarantine/acme-7', reason: 'tests still failing', fault: { code: 'VERIFY_FAILING' } };

let dir: string;
let dbPath: string;

function settings(enabled: boolean) {
  return { JOB_LEDGER_ENABLED: enabled, SQLITE_DB_PATH: dbPath, SQLITE_JOURNAL_MODE: 'DELETE' as const };
}

/** The gateway's quarantined row for the ticket, as the queue leaves it. */
function seedHeldRow(key = 'ACME-7'): void {
  const ledger = new SqliteJobLedger(dbPath, { journalMode: 'DELETE', now: () => HELD_AT, newId: () => 'job-held' });
  const id = ledger.record(key, { source: 'generic-json', summary: ITEM.title, payload: { kind: 'work-item', item: ITEM } });
  ledger.claim(id);
  ledger.finish(id, 'quarantined', undefined, 'held (VERIFY_FAILING): tests failed 3 times; kept on quarantine/acme-7');
  ledger.close();
}

function heldNow(): { total: number; ids: string[]; results: Array<string | undefined> } {
  const ledger = new SqliteJobLedger(dbPath, { journalMode: 'DELETE' });
  const { total, jobs } = ledger.latestHeld(200);
  ledger.close();
  return { total, ids: jobs.map((job) => job.id), results: jobs.map((job) => job.result) };
}

function inboxIds(): string[] {
  const ledger = new SqliteJobLedger(dbPath, { journalMode: 'DELETE' });
  const items = buildInbox({ gates: [], heldJobs: ledger.latestHeld(200).jobs });
  ledger.close();
  return items.map((item) => item.id);
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resumed-run-'));
  dbPath = path.join(dir, 'factory.db');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('recordResumedRun', () => {
  it('should clear the held item from the inbox when the resumed run delivers a pull request', () => {
    seedHeldRow();

    const id = recordResumedRun(settings(true), 'ACME-7', ITEM, DELIVERED, OPTIONS);

    expect([id, heldNow().total, inboxIds()]).toEqual(['job-resumed', 0, []]);
  });

  it('should store the resumed run as a finished row with its result and the resume source when it delivers', () => {
    seedHeldRow();

    recordResumedRun(settings(true), 'ACME-7', ITEM, DELIVERED, OPTIONS);

    const ledger = new SqliteJobLedger(dbPath, { journalMode: 'DELETE' });
    const row = ledger.get('job-resumed');
    ledger.close();
    expect(row).toMatchObject({ key: 'ACME-7', source: 'factory-resume', summary: 'Add greet helper', state: 'done', attempts: 1, result: 'pull request https://git.example.test/acme/widgets/pull/9', createdAt: '2026-12-02T10:00:00.000Z' });
  });

  it('should list the new hold in place of the old one when the resumed run is held again', () => {
    seedHeldRow();

    recordResumedRun(settings(true), 'ACME-7', ITEM, HELD_AGAIN, OPTIONS);

    expect(heldNow()).toEqual({ total: 1, ids: ['job-resumed'], results: ['held (VERIFY_FAILING): tests still failing; kept on quarantine/acme-7'] });
  });

  it('should clear a hold whose job key is a source event id when that key is passed', () => {
    seedHeldRow('tracker:ACME-7');

    recordResumedRun(settings(true), 'tracker:ACME-7', ITEM, DELIVERED, OPTIONS);

    expect(heldNow().total).toBe(0);
  });

  it('should write nothing and keep the old hold listed when the job ledger is off', () => {
    seedHeldRow();

    const id = recordResumedRun(settings(false), 'ACME-7', ITEM, DELIVERED, OPTIONS);

    expect([id, heldNow().ids]).toEqual([undefined, ['job-held']]);
  });

  it('should not create a database file when the job ledger is off', () => {
    recordResumedRun(settings(false), 'ACME-7', ITEM, DELIVERED, OPTIONS);

    expect(fs.existsSync(dbPath)).toBe(false);
  });
});
