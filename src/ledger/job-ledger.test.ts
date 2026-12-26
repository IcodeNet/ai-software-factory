import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LATEST_HELD_FROM, SqliteJobLedger } from './job-ledger';

const START = new Date('2026-10-22T09:00:00.000Z');
/** An invented bearer header, built from pieces so the local secret scan does not read the test itself as a leak. */
const FAKE_BEARER = ['Bear', 'er ', 'abcdefghijklm', 'nopqrstuvwxyz0123456789'].join('');
const RECORD = { source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item', item: { id: 'PROJ-1' } } };

let clock = START;
let ids = 0;
const open: SqliteJobLedger[] = [];

function makeLedger(dbPath = ':memory:'): SqliteJobLedger {
  clock = START;
  ids = 0;
  const ledger = new SqliteJobLedger(dbPath, { now: () => clock, newId: () => `job-${(ids += 1)}` });
  open.push(ledger);
  return ledger;
}

afterEach(() => {
  for (const ledger of open.splice(0)) ledger.close();
});

describe('SqliteJobLedger', () => {
  it('should find a recorded key when it was recorded inside the window, whatever its state', () => {
    const ledger = makeLedger();
    const id = ledger.record('teams:1792659500100', RECORD);
    ledger.finish(id, 'done');

    expect(ledger.hasKeySince('teams:1792659500100', '2026-10-22T08:00:00.000Z')).toBe(true);
  });

  it('should not find a key when it was recorded before the window or never', () => {
    const ledger = makeLedger();
    ledger.record('teams:1792659500100', RECORD);

    expect([ledger.hasKeySince('teams:1792659500100', '2026-10-22T10:00:00.000Z'), ledger.hasKeySince('teams:other', '2026-10-22T08:00:00.000Z')]).toEqual([false, false]);
  });

  it('should store a queued row with no attempts when a job is recorded', () => {
    const ledger = makeLedger();

    const id = ledger.record('PROJ-1', RECORD);

    expect(ledger.get(id)).toEqual({
      id: 'job-1',
      key: 'PROJ-1',
      source: 'jira-or-ado',
      summary: 'Add greet helper',
      state: 'queued',
      attempts: 0,
      recoveries: 0,
      createdAt: '2026-10-22T09:00:00.000Z',
      updatedAt: '2026-10-22T09:00:00.000Z',
      payload: { kind: 'work-item', item: { id: 'PROJ-1' } },
    });
  });

  it('should mask secrets in the summary and payload when a job is recorded', () => {
    const ledger = makeLedger();

    const id = ledger.record('PROJ-1', { source: 'jira', summary: 'Rotate token=abc123def456 for ada@example.com', payload: { body: 'password: hunter2hunter2' } });

    expect(ledger.get(id)).toMatchObject({ summary: 'Rotate [redacted] for [redacted]', payload: { body: 'password: [redacted]' } });
  });

  it('should store a finished row with one attempt and a masked result when a run made outside the queue is recorded', () => {
    const ledger = makeLedger();

    const id = ledger.recordFinished('PROJ-1', RECORD, 'quarantined', 'held (VERIFY_FAILING): tests failed; kept on quarantine/proj-1');

    expect(ledger.get(id)).toMatchObject({ key: 'PROJ-1', state: 'quarantined', attempts: 1, recoveries: 0, result: 'held (VERIFY_FAILING): tests failed; kept on quarantine/proj-1' });
  });

  it('should leave a row recorded as finished alone when recovering after a crash', () => {
    const ledger = makeLedger();
    ledger.recordFinished('PROJ-1', RECORD, 'done', 'pull request https://example.test/pr/1');

    expect(ledger.recover()).toEqual({ requeued: [], abandoned: [] });
  });

  it('should claim a queued job once and refuse a second claim when it is already running', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);

    expect(ledger.claim(id)).toBe(true);
    expect(ledger.claim(id)).toBe(false);
    expect(ledger.get(id)).toMatchObject({ state: 'running', attempts: 1 });
  });

  it('should keep a masked error when a job finishes as failed', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);
    ledger.claim(id);

    ledger.finish(id, 'failed', 'push failed: secret=s3cr3tvalue');

    expect(ledger.get(id)).toMatchObject({ state: 'failed', lastError: 'push failed: secret=[redacted]' });
  });

  it('should queue both queued and running jobs again when recovering after a crash', () => {
    const ledger = makeLedger();
    ledger.record('PROJ-1', RECORD);
    const running = ledger.record('PROJ-2', RECORD);
    ledger.claim(running);

    const result = ledger.recover();

    expect(result.requeued).toMatchObject([
      { id: 'job-1', leftIn: 'queued', state: 'queued', recoveries: 0 },
      { id: 'job-2', leftIn: 'running', state: 'queued', recoveries: 1 },
    ]);
    expect(result.abandoned).toEqual([]);
  });

  it('should quarantine a job instead of queueing it a second time when it was interrupted again after a recovery', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);
    ledger.claim(id);
    ledger.recover();
    ledger.claim(id);

    const result = ledger.recover();

    expect(result.requeued).toEqual([]);
    expect(result.abandoned).toMatchObject([{ id: 'job-1' }]);
    expect(ledger.get(id)).toMatchObject({ state: 'quarantined', lastError: 'interrupted again after one re-queue' });
  });

  it('should leave finished jobs alone when recovering', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);
    ledger.claim(id);
    ledger.finish(id, 'done');

    expect(ledger.recover()).toEqual({ requeued: [], abandoned: [] });
  });

  it('should purge only finished rows older than the retention window', () => {
    const ledger = makeLedger();
    const done = ledger.record('PROJ-1', RECORD);
    ledger.claim(done);
    ledger.finish(done, 'done');
    ledger.record('PROJ-2', RECORD);
    clock = new Date('2026-11-30T09:00:00.000Z');

    expect(ledger.purgeFinished(30)).toBe(1);
    expect(ledger.get('job-2')).toMatchObject({ state: 'queued' });
  });

  it('should add the newer columns when it opens a file written by the first table version', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-ledger-'));
    const dbPath = path.join(dir, 'old.db');
    const old = new Database(dbPath);
    old.exec(`CREATE TABLE job_ledger (id TEXT PRIMARY KEY, job_key TEXT NOT NULL, source TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO job_ledger VALUES ('job-old', 'PROJ-9', 'jira', 'Old job', 'null', 'running', 1, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z');`);
    old.close();

    const ledger = makeLedger(dbPath);

    expect(ledger.recover().requeued).toMatchObject([{ id: 'job-old', leftIn: 'running', recoveries: 1 }]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('SqliteJobLedger.list', () => {
  function seed(ledger: SqliteJobLedger): void {
    const first = ledger.record('PROJ-1', RECORD);
    clock = new Date(START.getTime() + 1000);
    const second = ledger.record('PROJ-2', { ...RECORD, summary: 'Second' });
    clock = new Date(START.getTime() + 2000);
    ledger.record('PROJ-3', { ...RECORD, summary: 'Third' });
    ledger.claim(first);
    ledger.finish(first, 'done');
    ledger.claim(second);
    ledger.finish(second, 'failed', 'boom');
  }

  it('should count every state, zero included, when the ledger holds a few jobs', () => {
    const ledger = makeLedger();
    seed(ledger);

    expect(ledger.list({ limit: 50 }).counts).toEqual({ queued: 1, running: 0, done: 1, failed: 1, quarantined: 0 });
  });

  it('should list the newest job first when no state is asked for', () => {
    const ledger = makeLedger();
    seed(ledger);

    expect(ledger.list({ limit: 50 }).jobs.map((job) => job.key)).toEqual(['PROJ-3', 'PROJ-2', 'PROJ-1']);
  });

  it('should keep the counts for all states but list only one state when a state is asked for', () => {
    const ledger = makeLedger();
    seed(ledger);

    const listing = ledger.list({ state: 'failed', limit: 50 });

    expect([listing.jobs.map((job) => job.key), listing.counts.queued]).toEqual([['PROJ-2'], 1]);
  });

  it('should stop at the limit when more jobs exist than were asked for', () => {
    const ledger = makeLedger();
    seed(ledger);

    expect(ledger.list({ limit: 2 }).jobs.map((job) => job.key)).toEqual(['PROJ-3', 'PROJ-2']);
  });

  it('should leave the payload out of every job when listing', () => {
    const ledger = makeLedger();
    seed(ledger);

    expect(Object.keys(ledger.list({ limit: 1 }).jobs[0] ?? {}).sort()).toEqual(['attempts', 'createdAt', 'id', 'key', 'recoveries', 'source', 'state', 'summary', 'updatedAt']);
  });

  it('should include the redacted last error when a job failed', () => {
    const ledger = makeLedger();
    seed(ledger);

    expect(ledger.list({ state: 'failed', limit: 1 }).jobs[0]?.lastError).toBe('boom');
  });

  it('should return zero counts and no jobs when the ledger is empty', () => {
    expect(makeLedger().list({ limit: 50 })).toEqual({ counts: { queued: 0, running: 0, done: 0, failed: 0, quarantined: 0 }, jobs: [] });
  });
});

describe('SqliteJobLedger result', () => {
  it('should store the result line when a job finishes with one', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);

    ledger.finish(id, 'done', undefined, 'branch ai-factory/proj-1 pushed (no PR provider)');

    expect(ledger.get(id)).toMatchObject({ state: 'done', result: 'branch ai-factory/proj-1 pushed (no PR provider)' });
  });

  it('should leave the result out when a job finishes without one', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);

    ledger.finish(id, 'done');

    expect(ledger.get(id)).not.toHaveProperty('result');
  });

  it('should mask a token and cut a long result', () => {
    const ledger = makeLedger();
    const id = ledger.record('PROJ-1', RECORD);

    ledger.finish(id, 'done', undefined, `https://x/pr/1 Authorization: ${FAKE_BEARER} ${'z'.repeat(900)}`);

    const stored = ledger.get(id)?.result ?? '';
    expect([stored.includes('abcdefghijklmnopqrstuvwxyz0123456789'), stored.length <= 500]).toEqual([false, true]);
  });

  it('should add the result column to a database made before it existed', () => {
    const file = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ledger-old-')), 'old.db');
    const old = new Database(file);
    old.exec("CREATE TABLE job_ledger (id TEXT PRIMARY KEY, job_key TEXT NOT NULL, source TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
    old.close();

    const ledger = makeLedger(file);
    const id = ledger.record('PROJ-1', RECORD);
    ledger.finish(id, 'done', undefined, 'ok');

    expect(ledger.get(id)?.result).toBe('ok');
  });
});

describe('SqliteJobLedger replaceResult', () => {
  const WAITING = 'waiting for a person to review the plan at gate ticket-to-pr:PROJ-1:abcd1234';

  it('should move the newest done row with that exact result on to the new state and result', () => {
    const ledger = makeLedger();
    const id = ledger.recordFinished('PROJ-1', RECORD, 'done', WAITING);

    const changed = ledger.replaceResult('PROJ-1', WAITING, 'quarantined', 'held (BASELINE_RED): red');

    expect([changed, ledger.get(id)?.state, ledger.get(id)?.result]).toEqual([true, 'quarantined', 'held (BASELINE_RED): red']);
  });

  it('should leave a row with a different result alone', () => {
    const ledger = makeLedger();
    const id = ledger.recordFinished('PROJ-1', RECORD, 'done', 'no changes were needed');

    expect([ledger.replaceResult('PROJ-1', WAITING, 'done', 'plan rejected'), ledger.get(id)?.result]).toEqual([false, 'no changes were needed']);
  });

  it('should leave a row that is not done alone', () => {
    const ledger = makeLedger();
    const id = ledger.recordFinished('PROJ-1', RECORD, 'failed', WAITING);

    expect([ledger.replaceResult('PROJ-1', WAITING, 'done', 'plan rejected'), ledger.get(id)?.state]).toEqual([false, 'failed']);
  });

  it('should leave an older row for the same key alone when a newer one exists', () => {
    const ledger = makeLedger();
    const older = ledger.recordFinished('PROJ-1', RECORD, 'done', WAITING);
    clock = new Date(START.getTime() + 1000);
    ledger.record('PROJ-1', RECORD);

    expect([ledger.replaceResult('PROJ-1', WAITING, 'done', 'plan rejected'), ledger.get(older)?.result]).toEqual([false, WAITING]);
  });

  it('should never touch a row that holds an AEEP dispatch', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-replace-')), 'jobs.db');
    const ledger = makeLedger(file);
    const key = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'example-task', 1])).digest('hex');
    const reserved = ledger.reserveAeepDispatch({ taskId: 'example-task', fence: 1, key, payloadSha256: 'a'.repeat(64) });
    const jobId = reserved.kind === 'reserved' ? reserved.receipt.jobId : '';
    const raw = new Database(file);
    raw.prepare("UPDATE job_ledger SET state = 'done', result = ? WHERE id = ?").run(WAITING, jobId);
    raw.close();

    expect([ledger.replaceResult(key, WAITING, 'done', 'plan rejected'), ledger.get(jobId)?.result]).toEqual([false, WAITING]);
  });
});

describe('SqliteJobLedger latestHeld', () => {
  it('should list a quarantined row while it is the newest row for its key', () => {
    const ledger = makeLedger();
    ledger.finish(ledger.record('PROJ-1', RECORD), 'quarantined', undefined, 'held: tests failed');

    expect(ledger.latestHeld(10)).toMatchObject({ total: 1, jobs: [{ key: 'PROJ-1', result: 'held: tests failed' }] });
  });

  it('should drop a quarantined row once a newer row with the same key exists', () => {
    const ledger = makeLedger();
    ledger.finish(ledger.record('PROJ-1', RECORD), 'quarantined', undefined, 'held: tests failed');
    clock = new Date('2026-10-22T10:00:00.000Z');
    ledger.record('PROJ-1', RECORD);

    expect(ledger.latestHeld(10)).toEqual({ total: 0, jobs: [] });
  });

  it('should count every held key but return only the limit', () => {
    const ledger = makeLedger();
    ledger.finish(ledger.record('PROJ-1', RECORD), 'quarantined');
    ledger.finish(ledger.record('PROJ-2', RECORD), 'quarantined');

    expect([ledger.latestHeld(1).total, ledger.latestHeld(1).jobs.length]).toEqual([2, 1]);
  });
});

describe('SqliteJobLedger job_key index', () => {
  const OLD_TABLE = 'CREATE TABLE job_ledger (id TEXT PRIMARY KEY, job_key TEXT NOT NULL, source TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)';
  const INDEX_NAMES = "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'job_ledger' AND name NOT LIKE 'sqlite_%' ORDER BY name";

  function tempDbPath(): string {
    return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-index-')), 'factory.db');
  }

  it('should create the job_key index when it opens a new database file', () => {
    const file = tempDbPath();
    makeLedger(file);
    const reader = new Database(file, { readonly: true });

    expect(reader.prepare(INDEX_NAMES).all()).toEqual([{ name: 'job_ledger_dispatch_key' }, { name: 'job_ledger_dispatch_pr' }, { name: 'job_ledger_dispatch_task' }, { name: 'job_ledger_key' }, { name: 'job_ledger_state' }]);
    reader.close();
  });

  it('should add the job_key index and keep the rows when it opens a database made before the index existed', () => {
    const file = tempDbPath();
    const old = new Database(file);
    old.exec(OLD_TABLE);
    old.exec("INSERT INTO job_ledger VALUES ('job-old', 'PROJ-9', 'jira', 'Old job', 'null', 'quarantined', 1, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')");
    old.close();

    const ledger = makeLedger(file);
    const reader = new Database(file, { readonly: true });

    expect(reader.prepare(INDEX_NAMES).all()).toEqual([{ name: 'job_ledger_dispatch_key' }, { name: 'job_ledger_dispatch_pr' }, { name: 'job_ledger_dispatch_task' }, { name: 'job_ledger_key' }, { name: 'job_ledger_state' }]);
    expect(ledger.latestHeld(10)).toMatchObject({ total: 1, jobs: [{ id: 'job-old', key: 'PROJ-9' }] });
    reader.close();
  });

  it('should look up newer rows for the same key through the job_key index when counting held jobs', () => {
    const file = tempDbPath();
    makeLedger(file);
    const reader = new Database(file, { readonly: true });

    const plan = reader.prepare<[], { detail: string }>(`EXPLAIN QUERY PLAN SELECT COUNT(*) AS total ${LATEST_HELD_FROM}`).all();

    expect(plan.map((step) => step.detail)).toContain('SEARCH later USING INDEX job_ledger_key (job_key=?)');
    reader.close();
  });
});

describe('SqliteJobLedger steering notes', () => {
  it('should store the job key, sender, length and time but not the text when a steering note is recorded', () => {
    const ledger = makeLedger();

    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 42);

    expect(ledger.steersBetween('2026-10-22T00:00:00.000Z', '2026-10-23T00:00:00.000Z')).toEqual([{ key: 'ACME-1', runId: 'ticket-to-pr:ACME-1:a1', who: 'river.lead', noteChars: 42, at: '2026-10-22T09:00:00.000Z' }]);
  });

  it('should leave out notes sent outside the window when steering notes are read', () => {
    const ledger = makeLedger();
    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 10);

    expect(ledger.steersBetween('2026-10-23T00:00:00.000Z', '2026-10-24T00:00:00.000Z')).toEqual([]);
  });

  it('should purge only notes older than the retention window', () => {
    const ledger = makeLedger();
    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 10);
    clock = new Date('2026-11-05T09:00:00.000Z');
    ledger.recordSteer('ticket-to-pr:ACME-2:b2', 'river.lead', 20);

    expect(ledger.purgeSteers(7)).toBe(1);
    expect(ledger.steersBetween('2026-10-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')).toMatchObject([{ key: 'ACME-2' }]);
  });

  it('should keep an old note while its job row is still inside the window when the job finished after the note', () => {
    const ledger = makeLedger();
    const id = ledger.record('ACME-1', RECORD);
    ledger.claim(id);
    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 10);
    clock = new Date('2026-10-28T09:00:00.000Z');
    ledger.finish(id, 'done');
    clock = new Date('2026-11-01T09:00:00.000Z');

    expect([ledger.purgeFinished(7), ledger.purgeSteers(7)]).toEqual([0, 0]);
  });

  it('should keep an old note while its job is unfinished', () => {
    const ledger = makeLedger();
    ledger.record('ACME-1', RECORD);
    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 10);
    clock = new Date('2026-12-01T09:00:00.000Z');

    expect(ledger.purgeSteers(7)).toBe(0);
  });

  it('should purge an old note in the same pass as its finished job', () => {
    const ledger = makeLedger();
    const id = ledger.record('ACME-1', RECORD);
    ledger.claim(id);
    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 10);
    ledger.finish(id, 'done');
    clock = new Date('2026-11-01T09:00:00.000Z');

    expect([ledger.purgeFinished(7), ledger.purgeSteers(7)]).toEqual([1, 1]);
  });

  it('should add the steering notes table and keep the jobs when it opens a database made before the table existed', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ledger-steer-')), 'factory.db');
    const old = new Database(file);
    old.exec('CREATE TABLE job_ledger (id TEXT PRIMARY KEY, job_key TEXT NOT NULL, source TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    old.exec("INSERT INTO job_ledger VALUES ('job-old', 'PROJ-9', 'jira', 'Old job', 'null', 'quarantined', 1, '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')");
    old.close();

    const ledger = makeLedger(file);
    ledger.recordSteer('ticket-to-pr:PROJ-9:c3', 'river.lead', 5);

    expect(ledger.steersBetween('2026-10-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')).toMatchObject([{ key: 'PROJ-9', noteChars: 5 }]);
    expect(ledger.latestHeld(10).total).toBe(1);
  });
});


describe('AEEP durable receipt reservation', () => {
  const identity = (fence = 1, payloadSha256 = 'a'.repeat(64)) => ({
    taskId: 'example-task', fence, payloadSha256,
    key: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'example-task', fence])).digest('hex'),
  });

  it('should bind one stable receipt and reject a conflicting digest or later generation', () => {
    const ledger = makeLedger();
    const expected = { dispatchKey: identity().key, payloadSha256: 'a'.repeat(64), jobId: 'job-1', state: 'quarantined' };
    expect(ledger.reserveAeepDispatch(identity())).toEqual({ kind: 'reserved', receipt: expected });
    expect(ledger.reserveAeepDispatch(identity())).toEqual({ kind: 'existing', receipt: expected });
    expect(ledger.reserveAeepDispatch(identity(1, 'b'.repeat(64)))).toEqual({ kind: 'conflict' });
    expect(ledger.reserveAeepDispatch(identity(2))).toEqual({ kind: 'conflict' });
    expect(ledger.lookupAeepDispatch(identity().key)).toEqual(expected);
    expect(ledger.statusAeepDispatch('job-1')).toEqual(expected);
    expect(ledger.statusAeepDispatch('absent')).toBeUndefined();
    expect(ledger.list({ limit: 10 }).counts.quarantined).toBe(1);
    expect(() => ledger.reserveAeepDispatch({ ...identity(), key: 'f'.repeat(64) })).toThrow('Invalid dispatch key');
  });

  it('should prevent the generic execution and recovery paths from processing reservations', () => {
    const ledger = makeLedger();
    ledger.reserveAeepDispatch(identity());
    expect(ledger.claim('job-1')).toBe(false);
    ledger.finish('job-1', 'done', undefined, 'unexpected');
    expect(ledger.get('job-1')).toMatchObject({ state: 'quarantined', attempts: 0, payload: { kind: 'aeep-reserved-v1' } });
    expect(ledger.recover()).toEqual({ requeued: [], abandoned: [] });
    expect(ledger.latestHeld(10)).toEqual({ total: 0, jobs: [] });
    clock = new Date('2027-01-01T00:00:00.000Z');
    expect(ledger.purgeFinished(1)).toBe(0);
    expect(ledger.statusAeepDispatch('job-1')).toMatchObject({ state: 'quarantined' });
    const normal = ledger.record('PROJ-1', RECORD);
    expect(ledger.claim(normal)).toBe(true);
    expect(ledger.statusAeepDispatch(normal)).toBeUndefined();
  });

  it('should exclude inert dispatch reservations from delivery window metrics', () => {
    const ledger = makeLedger();
    ledger.reserveAeepDispatch(identity());
    const normal = ledger.record('PROJ-1', RECORD);
    expect(ledger.createdBetween('2026-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z').map((job) => job.id)).toEqual([normal]);
  });

  it('should preserve the same binding across independent connections and restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-aeep-'));
    const dbPath = path.join(dir, 'ledger.db');
    const first = new SqliteJobLedger(dbPath, { newId: () => 'job-a' });
    const second = new SqliteJobLedger(dbPath, { newId: () => 'job-b' });
    try {
      expect(first.reserveAeepDispatch(identity())).toMatchObject({ kind: 'reserved', receipt: { jobId: 'job-a' } });
      expect(second.reserveAeepDispatch(identity())).toMatchObject({ kind: 'existing', receipt: { jobId: 'job-a' } });
      expect(second.reserveAeepDispatch(identity(2))).toEqual({ kind: 'conflict' });
    } finally { second.close(); first.close(); }
    const reopened = new SqliteJobLedger(dbPath);
    try {
      expect(reopened.statusAeepDispatch('job-a')).toMatchObject({ jobId: 'job-a', state: 'quarantined' });
      expect(reopened.recover()).toEqual({ requeued: [], abandoned: [] });
    } finally { reopened.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('AEEP exact PR binding', () => {
  const identity = (taskId: string) => ({ taskId, fence: 1, payloadSha256: 'a'.repeat(64),
    key: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', taskId, 1])).digest('hex') });
  const observation = (taskId: string, jobId: string) => ({ dispatchKey: identity(taskId).key,
    payloadSha256: 'a'.repeat(64), jobId, repository: 'example/widgets', baseSha: 'b'.repeat(40),
    headSha: 'c'.repeat(40), pullRequestNumber: 12 });

  it('should bind exactly once and deny mismatched receipts, changed commits and duplicate PR ownership', () => {
    const ledger = makeLedger();
    const first = observation('first', 'job-1');
    expect(ledger.bindAeepPullRequest(first)).toBe('missing');
    ledger.reserveAeepDispatch(identity('first'));
    ledger.reserveAeepDispatch(identity('second'));
    expect(ledger.bindAeepPullRequest({ ...first, payloadSha256: 'd'.repeat(64) })).toBe('missing');
    expect(() => ledger.bindAeepPullRequest({ ...first, pullRequestNumber: 0 })).toThrow('Invalid PR observation');
    expect(ledger.bindAeepPullRequest(first)).toBe('bound');
    expect(ledger.bindAeepPullRequest(first)).toBe('existing');
    expect(ledger.bindAeepPullRequest({ ...first, headSha: 'd'.repeat(40) })).toBe('conflict');
    expect(ledger.bindAeepPullRequest({ ...first, pullRequestNumber: 13 })).toBe('conflict');
    expect(ledger.bindAeepPullRequest({ ...observation('second', 'job-2'), repository: 'EXAMPLE/Widgets' })).toBe('conflict');
    expect(ledger.claim('job-1')).toBe(false);
    expect(ledger.statusAeepDispatch('job-1')).toMatchObject({ state: 'quarantined' });
    expect(ledger.recover()).toEqual({ requeued: [], abandoned: [] });
  });

  it('should preserve the binding across independent connections and restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-pr-binding-'));
    const dbPath = path.join(dir, 'ledger.db');
    const first = new SqliteJobLedger(dbPath, { newId: () => 'job-a' });
    const second = new SqliteJobLedger(dbPath);
    const input = observation('first', 'job-a');
    try {
      first.reserveAeepDispatch(identity('first'));
      expect(first.bindAeepPullRequest(input)).toBe('bound');
      expect(second.bindAeepPullRequest(input)).toBe('existing');
      expect(second.bindAeepPullRequest({ ...input, pullRequestNumber: 13 })).toBe('conflict');
    } finally { second.close(); first.close(); }
    const reopened = new SqliteJobLedger(dbPath);
    try {
      expect(reopened.bindAeepPullRequest(input)).toBe('existing');
      expect(reopened.purgeFinished(1)).toBe(0);
    } finally { reopened.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('AEEP durable one-shot PR attempt', () => {
  it.each(['WAL', 'DELETE'] as const)('should keep durable sync on the actual %s ledger connection', (journalMode) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-pr-durability-'));
    const dbPath = path.join(dir, 'ledger.db');
    const ledger = new SqliteJobLedger(dbPath, { journalMode });
    try {
      expect(ledger['db'].pragma('journal_mode', { simple: true })).toBe(journalMode.toLowerCase());
      expect(ledger['db'].pragma('synchronous', { simple: true })).toBe(3);
    } finally { ledger.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  const identity = { taskId: 'attempt-task', fence: 1, payloadSha256: 'a'.repeat(64),
    key: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'attempt-task', 1])).digest('hex') };
  const input = { dispatchKey: identity.key, payloadSha256: identity.payloadSha256, jobId: 'job-1',
    repository: 'example/widgets', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };

  it('should reserve only once and reject changed identity or conflicting observed commit', () => {
    const ledger = makeLedger();
    expect(ledger.reserveAeepPrAttempt(input)).toBe('missing');
    ledger.reserveAeepDispatch(identity);
    expect(ledger.reserveAeepPrAttempt(input)).toBe('reserved');
    expect(ledger.reserveAeepPrAttempt(input)).toBe('uncertain');
    expect(ledger.reserveAeepPrAttempt({ ...input, headSha: 'd'.repeat(40) })).toBe('conflict');
    expect(ledger.bindAeepPullRequest({ ...input, headSha: 'd'.repeat(40), pullRequestNumber: 12 })).toBe('conflict');
    expect(ledger.bindAeepPullRequest({ ...input, pullRequestNumber: 12 })).toBe('bound');
    expect(ledger.reserveAeepPrAttempt(input)).toBe('already-bound');
    expect(ledger.claim('job-1')).toBe(false);
  });

  it('should refuse another creation after a crash or across another connection', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-pr-attempt-'));
    const dbPath = path.join(dir, 'ledger.db');
    const first = new SqliteJobLedger(dbPath, { newId: () => 'job-1' });
    const second = new SqliteJobLedger(dbPath);
    try {
      first.reserveAeepDispatch(identity);
      expect(first.reserveAeepPrAttempt(input)).toBe('reserved');
      expect(second.reserveAeepPrAttempt(input)).toBe('uncertain');
    } finally { second.close(); first.close(); }
    const reopened = new SqliteJobLedger(dbPath);
    try {
      expect(reopened.reserveAeepPrAttempt(input)).toBe('uncertain');
      expect(reopened.recover()).toEqual({ requeued: [], abandoned: [] });
      expect(reopened.bindAeepPullRequest({ ...input, pullRequestNumber: 12 })).toBe('bound');
      expect(reopened.reserveAeepPrAttempt(input)).toBe('already-bound');
    } finally { reopened.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('should refuse a new attempt when an exact prior observation was bound without a marker', () => {
    const ledger = makeLedger();
    ledger.reserveAeepDispatch(identity);
    expect(ledger.bindAeepPullRequest({ ...input, pullRequestNumber: 12 })).toBe('bound');
    expect(ledger.reserveAeepPrAttempt(input)).toBe('already-bound');
  });
});

describe('AEEP close claim', () => {
  const WINDOW = 600_000;
  const LEASE = 600_000;
  const identity = { taskId: 'claim-task', fence: 1, payloadSha256: 'a'.repeat(64),
    key: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'claim-task', 1])).digest('hex') };
  const intent = { dispatchKey: identity.key, payloadSha256: identity.payloadSha256, jobId: 'job-1',
    repository: 'example/widgets', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };
  /** A key whose effect started at 1,000 ms and ended, so it is `unresolved` and old enough 10 minutes later. */
  function unresolved(ledger: SqliteJobLedger): void {
    ledger.reserveAeepDispatch(identity);
    expect(ledger.startAeepPrEffect(intent, 'claim-task', 1, 1_000)).toBe('started');
    ledger.endAeepPrEffect(identity.key, 2_000, 'completed');
  }
  const PAST_WINDOW = 1_000 + WINDOW;
  const claim = (ledger: SqliteJobLedger, number = 12, nowMs = PAST_WINDOW) => ledger.claimAeepClose(identity.key, number, nowMs, WINDOW, LEASE);
  const expectClaimed = (r: ReturnType<typeof claim>) => {
    if (r.kind !== 'claimed') throw new Error(`expected a claim, got ${r.reason}`);
    return r.claim;
  };

  it('should grant a claim for a key that is unresolved past the window, with generation 1', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expect(claim(ledger)).toEqual({ kind: 'claimed', claim: { key: identity.key, pullRequestNumber: 12, generation: 1 } });
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ generation: 1, state: 'held' });
  });

  it('should grant exactly one of two claims on the same key and pull request, the second seeing a live claim', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const results = [claim(ledger), claim(ledger)];
    expect(results.filter(r => r.kind === 'claimed')).toHaveLength(1);
    expect(results[1]).toEqual({ kind: 'refused', reason: 'live-claim' });
  });

  it('should grant exactly one claim when two connections to one file claim at once', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-claim-'));
    const file = path.join(dir, 'ledger.db');
    try {
      const first = makeLedger(file);
      const second = makeLedger(file);
      unresolved(first);
      const results = [claim(first), claim(second)];
      expect(results.map(r => r.kind).sort()).toEqual(['claimed', 'refused']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('should refuse a second pull request on the same key while the first claim is live', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expectClaimed(claim(ledger, 12));
    expect(claim(ledger, 13)).toEqual({ kind: 'refused', reason: 'live-claim' });
  });

  it.each([
    ['a key the ledger does not know', (l: SqliteJobLedger) => l.claimAeepClose('f'.repeat(64), 12, PAST_WINDOW, WINDOW, LEASE), 'unknown-key'],
    ['a key whose request is still in flight', (l: SqliteJobLedger) => { l.reserveAeepDispatch(identity); l.startAeepPrEffect(intent, 'claim-task', 1, 1_000); return claim(l); }, 'in-flight'],
    ['a key inside the window', (l: SqliteJobLedger) => { unresolved(l); return claim(l, 12, PAST_WINDOW - 1); }, 'within-window'],
    ['a bound key', (l: SqliteJobLedger) => { unresolved(l); l.bindAeepPullRequest({ ...intent, pullRequestNumber: 12 }); return claim(l, 12); }, 'bound'],
    ['a pull request number bound to another job', (l: SqliteJobLedger) => {
      unresolved(l);
      l.reserveAeepDispatch({ ...identity, taskId: 'other-task', key: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'other-task', 1])).digest('hex') });
      l.bindAeepPullRequest({ ...intent, dispatchKey: createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'other-task', 1])).digest('hex'), jobId: 'job-2', pullRequestNumber: 40 });
      return claim(l, 40);
    }, 'number-bound-elsewhere'],
    ['a revoked key', (l: SqliteJobLedger) => { unresolved(l); l.revokeAeepFence('claim-task', 1, 'n-1', 5_000); return claim(l); }, 'revoked'],
  ] as const)('should refuse a claim for %s', (_name, act, reason) => {
    const ledger = makeLedger();
    expect(act(ledger)).toEqual({ kind: 'refused', reason });
  });

  it('should refuse a claim for a key with no pull request attempt', () => {
    const ledger = makeLedger();
    ledger.reserveAeepDispatch(identity);
    expect(claim(ledger)).toEqual({ kind: 'refused', reason: 'unknown-key' });
  });

  it('should reject malformed input without writing a claim', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expect(() => ledger.claimAeepClose('not-a-key', 12, PAST_WINDOW, WINDOW, LEASE)).toThrow('Invalid close claim');
    expect(() => ledger.claimAeepClose(identity.key, 0, PAST_WINDOW, WINDOW, LEASE)).toThrow('Invalid close claim');
    expect(() => ledger.claimAeepClose(identity.key, 12, Number.NaN, WINDOW, LEASE)).toThrow('Invalid close claim');
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toBeUndefined();
  });

  it('should confirm only the holder, and only while the lease lasts', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(true);
    expect(ledger.beginAeepClose({ ...held, generation: 2 }, PAST_WINDOW + 1, LEASE)).toBe(false);
    expect(ledger.beginAeepClose({ ...held, pullRequestNumber: 13 }, PAST_WINDOW + 1, LEASE)).toBe(false);
    expect(ledger.beginAeepClose(held, PAST_WINDOW + LEASE, LEASE)).toBe(false);
  });

  it('should void the claim when a bind lands after it, so the holder may not close', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    expect(ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 12 })).toBe('bound');
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'voided' });
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(false);
    expect(ledger.completeAeepCloseClaim(held, PAST_WINDOW + 2)).toBe(false);
  });

  it('should refuse a claim after a bind that came first', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expect(ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 12 })).toBe('bound');
    expect(claim(ledger, 13)).toEqual({ kind: 'refused', reason: 'bound' });
  });

  it.each(['completed', 'released', 'unconfirmed'] as const)('should not confirm a claim that has already been %s', state => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    const settle = { completed: () => ledger.completeAeepCloseClaim(held, PAST_WINDOW + 1), released: () => ledger.releaseAeepCloseClaim(held, PAST_WINDOW + 1),
      unconfirmed: () => ledger.markAeepCloseUnconfirmed(held, PAST_WINDOW + 1) }[state];
    expect(settle()).toBe(true);
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 2, LEASE)).toBe(false);
  });

  it('should refuse the confirmation when the key is bound even if the bind did not void the claim', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-claim-bound-'));
    const file = path.join(dir, 'ledger.db');
    try {
      const ledger = makeLedger(file);
      unresolved(ledger);
      const held = expectClaimed(claim(ledger));
      // A binding written by something that does not know about claims (for example an older gateway version on the same file).
      const raw = new Database(file);
      raw.prepare("UPDATE job_ledger SET dispatch_pr_binding_hash = 'x', dispatch_pr_identity_hash = 'y', dispatch_pr_number = 99 WHERE dispatch_key = ?").run(identity.key);
      raw.close();
      expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'held' });
      expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('should leave a claim held when a different key binds a different pull request', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger, 12));
    const otherKey = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'other-task', 1])).digest('hex');
    ledger.reserveAeepDispatch({ ...identity, taskId: 'other-task', key: otherKey });
    expect(ledger.bindAeepPullRequest({ ...intent, dispatchKey: otherKey, jobId: 'job-2', pullRequestNumber: 41 })).toBe('bound');
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(true);
  });

  it('should refuse the confirmation when the number became bound to another job after the claim', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger, 40));
    const otherKey = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'other-task', 1])).digest('hex');
    ledger.reserveAeepDispatch({ ...identity, taskId: 'other-task', key: otherKey });
    expect(ledger.bindAeepPullRequest({ ...intent, dispatchKey: otherKey, jobId: 'job-2', pullRequestNumber: 40 })).toBe('bound');
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(false);
  });

  it('should let the holder complete once, and let a later claim on the same key take a new generation', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const first = expectClaimed(claim(ledger, 12));
    expect(ledger.completeAeepCloseClaim(first, PAST_WINDOW + 1)).toBe(true);
    expect(ledger.completeAeepCloseClaim(first, PAST_WINDOW + 2)).toBe(false);
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'completed' });
    const second = expectClaimed(claim(ledger, 13, PAST_WINDOW + 3));
    expect(second.generation).toBe(2);
  });

  it('should let a released claim be taken again with a higher generation, and stop the old holder', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const first = expectClaimed(claim(ledger));
    expect(ledger.releaseAeepCloseClaim(first, PAST_WINDOW + 1)).toBe(true);
    const second = expectClaimed(claim(ledger, 12, PAST_WINDOW + 2));
    expect(second.generation).toBe(2);
    expect(ledger.beginAeepClose(first, PAST_WINDOW + 3, LEASE)).toBe(false);
    expect(ledger.releaseAeepCloseClaim(first, PAST_WINDOW + 3)).toBe(false);
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ generation: 2, state: 'held' });
  });

  it('should block a new claim on a close whose answer was lost, until a person settles it', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    expect(ledger.markAeepCloseUnconfirmed(held, PAST_WINDOW + 1)).toBe(true);
    expect(claim(ledger, 12, PAST_WINDOW + LEASE * 10)).toEqual({ kind: 'refused', reason: 'unconfirmed' });
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'unconfirmed' });
  });

  it('should void the stale held claim on another pull request when a takeover happens, so its old holder is refused everywhere', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const stale = expectClaimed(claim(ledger, 12));
    const taken = expectClaimed(claim(ledger, 13, PAST_WINDOW + LEASE));
    expect(taken.generation).toBe(2);
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ generation: 1, state: 'voided' });
    // Same clock as the takeover, so only the voiding (not the lease) can be what refuses the old holder.
    expect(ledger.beginAeepClose(stale, PAST_WINDOW + LEASE, LEASE)).toBe(false);
    expect(ledger.completeAeepCloseClaim(stale, PAST_WINDOW + LEASE)).toBe(false);
    expect(ledger.releaseAeepCloseClaim(stale, PAST_WINDOW + LEASE)).toBe(false);
    expect(ledger.markAeepCloseUnconfirmed(stale, PAST_WINDOW + LEASE)).toBe(false);
    expect(ledger.readAeepCloseClaim(identity.key, 13)).toMatchObject({ generation: 2, state: 'held' });
  });

  it('should leave a live claim alone when a claim is refused, and not touch it when another key is claimed', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expectClaimed(claim(ledger, 12));
    expect(claim(ledger, 13, PAST_WINDOW + LEASE - 1)).toEqual({ kind: 'refused', reason: 'live-claim' });
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'held' });
    expect(ledger.readAeepCloseClaim(identity.key, 13)).toBeUndefined();
    const otherKey = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'other-task', 1])).digest('hex');
    ledger.reserveAeepDispatch({ ...identity, taskId: 'other-task', key: otherKey });
    expect(ledger.startAeepPrEffect({ ...intent, dispatchKey: otherKey, jobId: 'job-2' }, 'other-task', 1, 1_000)).toBe('started');
    ledger.endAeepPrEffect(otherKey, 2_000, 'completed');
    expectClaimed(ledger.claimAeepClose(otherKey, 14, PAST_WINDOW + LEASE, WINDOW, LEASE));
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'held' });
  });

  it('should report an open close claim only on the key that holds it, with two keys in the ledger', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const otherKey = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'other-task', 1])).digest('hex');
    ledger.reserveAeepDispatch({ ...identity, taskId: 'other-task', key: otherKey });
    expect(ledger.startAeepPrEffect({ ...intent, dispatchKey: otherKey, jobId: 'job-2' }, 'other-task', 1, 1_000)).toBe('started');
    ledger.endAeepPrEffect(otherKey, 2_000, 'completed');
    const held = expectClaimed(claim(ledger));
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(true);
    const rows = ledger.listAeepRepairJobs();
    expect(rows.find(r => r.key === identity.key)?.closeClaimOpen).toBe(true);
    expect(rows.find(r => r.key === otherKey)).toBeDefined();
    expect(rows.find(r => r.key === otherKey)?.closeClaimOpen).toBeUndefined();
  });

  it('should move a claim to closing when the close begins, so the same key and pull request cannot begin again', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(true);
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ generation: 1, state: 'closing' });
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 2, LEASE)).toBe(false);
  });

  it('should refuse a claim on the key while a claim is closing inside its lease', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expect(ledger.beginAeepClose(expectClaimed(claim(ledger, 12)), PAST_WINDOW + 1, LEASE)).toBe(true);
    expect(claim(ledger, 13, PAST_WINDOW + LEASE - 1)).toEqual({ kind: 'refused', reason: 'live-claim' });
  });

  it('should never take over a closing claim past its lease, and treat it as an unconfirmed close for that pull request', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    expect(ledger.beginAeepClose(expectClaimed(claim(ledger, 12)), PAST_WINDOW + 1, LEASE)).toBe(true);
    expect(claim(ledger, 12, PAST_WINDOW + LEASE * 100)).toEqual({ kind: 'refused', reason: 'unconfirmed' });
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ generation: 1, state: 'closing' });
    // Another pull request on the key is still claimable, and the closing row is not voided by that takeover.
    expectClaimed(claim(ledger, 13, PAST_WINDOW + LEASE * 100));
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state: 'closing' });
  });

  it.each(['completed', 'released', 'unconfirmed'] as const)('should let the holder settle a closing claim as %s', state => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(true);
    const settle = { completed: () => ledger.completeAeepCloseClaim(held, PAST_WINDOW + 2), released: () => ledger.releaseAeepCloseClaim(held, PAST_WINDOW + 2),
      unconfirmed: () => ledger.markAeepCloseUnconfirmed(held, PAST_WINDOW + 2) }[state];
    expect(settle()).toBe(true);
    expect(ledger.readAeepCloseClaim(identity.key, 12)).toMatchObject({ state });
  });

  it('should let a closing claim that was released (nothing was sent) be claimed again at once', () => {
    const ledger = makeLedger();
    unresolved(ledger);
    const held = expectClaimed(claim(ledger));
    expect(ledger.beginAeepClose(held, PAST_WINDOW + 1, LEASE)).toBe(true);
    expect(ledger.releaseAeepCloseClaim(held, PAST_WINDOW + 2)).toBe(true);
    expect(expectClaimed(claim(ledger, 12, PAST_WINDOW + 3)).generation).toBe(2);
  });

  it('should keep a claim across a crash, refuse a second run inside the lease and let it take over after', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-claim-crash-'));
    const file = path.join(dir, 'ledger.db');
    try {
      const first = makeLedger(file);
      unresolved(first);
      const dead = expectClaimed(claim(first));
      // The process stops between the claim and the close: nothing completes or releases the claim.
      first.close();
      const restarted = makeLedger(file);
      expect(restarted.readAeepCloseClaim(identity.key, 12)).toMatchObject({ generation: 1, state: 'held' });
      expect(claim(restarted, 12, PAST_WINDOW + LEASE - 1)).toEqual({ kind: 'refused', reason: 'live-claim' });
      const taken = expectClaimed(claim(restarted, 12, PAST_WINDOW + LEASE));
      expect(taken.generation).toBe(2);
      expect(restarted.beginAeepClose(dead, PAST_WINDOW + LEASE + 1, LEASE)).toBe(false);
      expect(restarted.beginAeepClose(taken, PAST_WINDOW + LEASE + 1, LEASE)).toBe(true);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('should add the claim table to a ledger file made before it existed, keeping every other row', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-claim-migrate-'));
    const file = path.join(dir, 'ledger.db');
    try {
      const old = makeLedger(file);
      unresolved(old);
      old.close();
      const raw = new Database(file);
      raw.exec('DROP TABLE aeep_close_claim');
      expect(raw.prepare("SELECT name FROM sqlite_master WHERE name = 'aeep_close_claim'").all()).toEqual([]);
      raw.close();
      const migrated = makeLedger(file);
      expect(migrated.listAeepRepairJobs()).toEqual([{ key: identity.key, state: 'unresolved', sinceMs: 1_000 }]);
      expect(expectClaimed(claim(migrated)).generation).toBe(1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
