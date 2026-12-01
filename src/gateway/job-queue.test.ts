import { describe, expect, it, vi } from 'vitest';
import { InMemoryQueue } from '../adapters/queue/in-memory';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { JobQueue } from './job-queue';

const RECORD = { source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item' } };

function makeLedger(): SqliteJobLedger {
  let ids = 0;
  return new SqliteJobLedger(':memory:', { newId: () => `job-${(ids += 1)}` });
}

/** Stands in for a second runner that took the row first. */
class ClaimedElsewhereLedger extends SqliteJobLedger {
  override claim(): boolean {
    return false;
  }
}

class FailingWriteLedger extends SqliteJobLedger {
  override record(): string {
    throw new Error('disk full');
  }
}

describe('JobQueue', () => {
  it('should report a duplicate when the same ticket is already queued', () => {
    const queue = new JobQueue(makeMockLogger());
    const never = () => new Promise<void>(() => undefined);

    queue.enqueue('PROJ-1', never);

    expect(queue.enqueue('PROJ-1', never)).toBe('duplicate');
  });

  it('should refuse new work when the queue is closed', async () => {
    const queue = new JobQueue(makeMockLogger());

    await queue.close(10);

    expect(queue.enqueue('PROJ-1', async () => undefined)).toBe('closed');
  });

  it('should keep running later jobs when an earlier job throws', async () => {
    const queue = new JobQueue(makeMockLogger());
    const ran: string[] = [];

    queue.enqueue('PROJ-1', async () => Promise.reject(new Error('boom')));
    queue.enqueue('PROJ-2', async () => ran.push('PROJ-2'));
    await queue.whenIdle();

    expect(ran).toEqual(['PROJ-2']);
  });

  it('should finish the running job when closed', async () => {
    const queue = new JobQueue(makeMockLogger());
    const ran: string[] = [];

    queue.enqueue('PROJ-1', async () => ran.push('PROJ-1'));

    expect(await queue.close(1000)).toBe(true);
    expect(ran).toEqual(['PROJ-1']);
  });
});

describe('JobQueue pause', () => {
  it('should accept jobs while paused and start none until resumed', async () => {
    const queue = new JobQueue(makeMockLogger());
    const ran: string[] = [];
    queue.pause('ann');

    const answer = queue.enqueue('PROJ-1', async () => ran.push('PROJ-1'));
    await queue.whenIdle();
    const whilePaused = [...ran];
    queue.resume();
    await queue.whenIdle();

    expect([answer, whilePaused, ran, queue.paused]).toEqual(['accepted', [], ['PROJ-1'], undefined]);
  });

  it('should let the running job finish and hold the next one when paused mid-queue', async () => {
    const queue = new JobQueue(makeMockLogger());
    const ran: string[] = [];
    queue.enqueue('PROJ-1', async () => {
      queue.pause('ann');
      ran.push('PROJ-1');
    });
    queue.enqueue('PROJ-2', async () => ran.push('PROJ-2'));

    await queue.whenIdle();

    expect([ran, queue.size, queue.paused]).toEqual([['PROJ-1'], 1, 'ann']);
  });

  it('should keep the first person who paused when paused twice', () => {
    const queue = new JobQueue(makeMockLogger());

    queue.pause('ann');
    queue.pause('bob');

    expect(queue.paused).toBe('ann');
  });
});

describe('JobQueue with a ledger', () => {
  it('should write a queued row before it returns accepted when a record is given', () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    const result = queue.enqueue('PROJ-1', () => new Promise<void>(() => undefined), RECORD);

    expect(result).toBe('accepted');
    expect(ledger.get('job-1')).toMatchObject({ key: 'PROJ-1', source: 'jira-or-ado' });
  });

  it('should mark the row done when the job finishes', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => ({ status: 'pr_created' }), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'done', attempts: 1 });
  });

  it('should mark the row quarantined when the job returns a quarantined outcome', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => ({ status: 'quarantined' }), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'quarantined' });
  });

  it('should mark the row quarantined when a routed run inside a dispatch outcome was quarantined', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => ({ trail: [], results: [{ status: 'quarantined', workflowId: 'ticket-to-pr' }] }), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'quarantined' });
  });

  it('should mark the row quarantined when a routed run was blocked', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => ({ trail: [], results: [{ status: 'blocked', workflowId: 'ticket-to-pr' }] }), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'quarantined' });
  });

  it('should mark the row done when every routed run completed or was skipped', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => ({ trail: [], results: [{ status: 'completed' }, { status: 'skipped' }, { status: 'not_triggered' }] }), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'done' });
  });

  it('should mark the row done when a dispatch outcome has no routed runs', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => ({ trail: [], results: [] }), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'done' });
  });

  it('should mark the row failed with a masked reason when the job throws', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.enqueue('PROJ-1', async () => Promise.reject(new Error('clone failed: token=abcdef123456')), RECORD);
    await queue.whenIdle();

    expect(ledger.get('job-1')).toMatchObject({ state: 'failed', lastError: 'clone failed: token=[redacted]' });
  });

  it('should refuse the job when the ledger write fails', () => {
    const ledger = new FailingWriteLedger(':memory:');
    const queue = new JobQueue(makeMockLogger(), { ledger });

    expect(queue.enqueue('PROJ-1', async () => undefined, RECORD)).toBe('closed');
  });

  it('should keep queued rows in the ledger when the queue closes before they run', async () => {
    const ledger = makeLedger();
    const queue = new JobQueue(makeMockLogger(), { ledger });
    let release = () => undefined as void;
    queue.enqueue('PROJ-1', () => new Promise<void>((resolve) => { release = resolve; }), RECORD);
    queue.enqueue('PROJ-2', async () => undefined, RECORD);

    const closing = queue.close(1000);
    release();
    await closing;

    expect(ledger.get('job-2')).toMatchObject({ state: 'queued' });
  });

  it('should run each unfinished job once when it recovers after a restart', async () => {
    const ledger = makeLedger();
    ledger.record('PROJ-1', RECORD);
    ledger.claim(ledger.record('PROJ-2', RECORD));
    const queue = new JobQueue(makeMockLogger(), { ledger });
    const ran: string[] = [];

    const count = queue.recover((row) => async () => ran.push(row.key));
    await queue.whenIdle();

    expect(count).toBe(2);
    expect(ran).toEqual(['PROJ-1', 'PROJ-2']);
    expect(ledger.recover()).toEqual({ requeued: [], abandoned: [] });
  });

  it('should skip a job when another runner already claimed its row', async () => {
    const ledger = new ClaimedElsewhereLedger(':memory:');
    ledger.record('PROJ-1', RECORD);
    const queue = new JobQueue(makeMockLogger(), { ledger });
    const ran: string[] = [];

    queue.recover((row) => async () => ran.push(row.key));
    await queue.whenIdle();

    expect(ran).toEqual([]);
  });

  it('should mark a row failed when it cannot be rebuilt on recovery', () => {
    const ledger = makeLedger();
    ledger.record('PROJ-1', RECORD);
    const queue = new JobQueue(makeMockLogger(), { ledger });

    queue.recover(() => undefined);

    expect(ledger.get('job-1')).toMatchObject({ state: 'failed', lastError: 'could not rebuild the job from the ledger' });
  });

  it('should recover nothing when no ledger is set', () => {
    const queue = new JobQueue(makeMockLogger());

    expect(queue.recover(() => async () => undefined)).toBe(0);
  });
});

describe('JobQueue scale signal', () => {
  it('should send a message to the scale signal when a job is pushed, so a host sees work waiting', async () => {
    const scaleSignal = new InMemoryQueue();
    const queue = new JobQueue(makeMockLogger(), { scaleSignal });
    let release: () => void = () => undefined;
    const job = () => new Promise<void>((resolve) => (release = resolve));

    queue.enqueue('PROJ-1', job);
    await flush();

    expect(await scaleSignal.approximateLength()).toBe(1);
    release();
    await queue.whenIdle();
  });

  it('should delete the message once the job finishes, so a host can scale down again', async () => {
    const scaleSignal = new InMemoryQueue();
    const queue = new JobQueue(makeMockLogger(), { scaleSignal });

    queue.enqueue('PROJ-1', async () => undefined);
    await queue.whenIdle();

    expect(await scaleSignal.approximateLength()).toBe(0);
  });

  it('should delete the message even when the job throws', async () => {
    const scaleSignal = new InMemoryQueue();
    const queue = new JobQueue(makeMockLogger(), { scaleSignal });

    queue.enqueue('PROJ-1', async () => { throw new Error('boom'); });
    await queue.whenIdle();

    expect(await scaleSignal.approximateLength()).toBe(0);
  });

  it('should still run the job normally when the scale signal fails to send', async () => {
    const scaleSignal = { send: async () => { throw new Error('storage down'); }, receive: async () => [], delete: async () => undefined, approximateLength: async () => 0 };
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const queue = new JobQueue(logger, { scaleSignal });
    let ran = false;

    queue.enqueue('PROJ-1', async () => void (ran = true));
    await queue.whenIdle();

    expect(ran).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ ticketId: 'PROJ-1' }), 'scale signal send failed; continuing without it');
  });
});

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
