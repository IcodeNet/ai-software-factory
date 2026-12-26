import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { buildWriteBacks, afterRun } from '../gateway/write-back';
import type { TicketPort } from '../ports/ticket';
import type { WorkItem } from '../ports/work-item';
import { alreadyRecordedFor, eventRecord, jobRebuilder, planResumeRecord, wireIntakeDurability, workItemRecord } from './wire';
import { SqliteDeliveryIdStore } from './delivery-ids';
import { SqliteJobLedger, type JobRow } from './job-ledger';
import { summariseMetrics } from '../metrics/summary';

const OFF = { SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL' as const, JOB_LEDGER_ENABLED: false, JOB_LEDGER_RETENTION_DAYS: 30, JOB_LEDGER_PURGE_HOURS: 0, DELIVERY_ID_TTL_MINUTES: 0, WEBHOOK_RATE_LIMIT_PER_MINUTE: 0, WEBHOOK_MAX_AGE_SECONDS: 0 };

function rowWith(payload: unknown): JobRow {
  return { id: 'job-1', key: 'PROJ-1', source: 'jira-or-ado', summary: 's', state: 'queued', attempts: 0, recoveries: 0, createdAt: '2026-10-22T09:00:00.000Z', updatedAt: '2026-10-22T09:00:00.000Z', payload };
}

describe('wireIntakeDurability', () => {
  it('should build no ledger and no delivery store when every setting is off', () => {
    const wired = wireIntakeDurability(OFF, makeMockLogger());

    expect(wired.ledger).toBeUndefined();
    expect(wired.intake).toEqual({ rateLimitPerMinute: 0, maxAgeSeconds: 0 });
  });

  it('should build the ledger and the delivery store when both are turned on', () => {
    const wired = wireIntakeDurability({ ...OFF, JOB_LEDGER_ENABLED: true, DELIVERY_ID_TTL_MINUTES: 60 }, makeMockLogger());

    expect(wired.ledger).toBeDefined();
    expect(wired.intake.deliveryIds).toBeDefined();
    wired.close();
  });
});

describe('wireIntakeDurability timed ledger purge', () => {
  const LEDGER_ON = { ...OFF, JOB_LEDGER_ENABLED: true, JOB_LEDGER_PURGE_HOURS: 6 };
  const SIX_HOURS_MS = 21_600_000;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should purge an old finished job on the next tick when the gateway keeps running past the window', () => {
    vi.useFakeTimers({ now: new Date('2026-10-01T09:00:00.000Z') });
    const wired = wireIntakeDurability(LEDGER_ON, makeMockLogger());
    const id = wired.ledger?.record('ACME-1', workItemRecord(makeMockWorkItem(), 'webhook')) ?? '';
    wired.ledger?.claim(id);
    wired.ledger?.finish(id, 'done');
    vi.setSystemTime(new Date('2026-11-01T09:00:00.000Z'));

    const beforeTick = wired.ledger?.get(id)?.state;
    vi.advanceTimersByTime(SIX_HOURS_MS);

    expect([beforeTick, wired.ledger?.get(id)]).toEqual(['done', undefined]);
    wired.close();
  });

  it('should stop the purge timer when the gateway shuts down', () => {
    vi.useFakeTimers();
    const wired = wireIntakeDurability(LEDGER_ON, makeMockLogger());
    const purge = vi.spyOn(SqliteJobLedger.prototype, 'purgeFinished');

    wired.close();
    vi.advanceTimersByTime(SIX_HOURS_MS * 2);

    expect([vi.getTimerCount(), purge.mock.calls.length]).toEqual([0, 0]);
  });

  it('should start no timer when JOB_LEDGER_PURGE_HOURS is 0', () => {
    vi.useFakeTimers();
    const wired = wireIntakeDurability({ ...LEDGER_ON, JOB_LEDGER_PURGE_HOURS: 0 }, makeMockLogger());

    expect(vi.getTimerCount()).toBe(0);
    wired.close();
  });

  it('should log a failed tick and keep the timer running when a purge throws', () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const wired = wireIntakeDurability(LEDGER_ON, logger);
    const purge = vi.spyOn(SqliteJobLedger.prototype, 'purgeFinished').mockImplementation(() => {
      throw new Error('database is locked');
    });

    vi.advanceTimersByTime(SIX_HOURS_MS * 2);

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed ledger purge failed');
    expect(purge.mock.calls.length).toBe(2);
    wired.close();
  });

  it('should keep a steering note while its job is kept, so the ticket does not read as hands-off', () => {
    vi.useFakeTimers({ now: new Date('2026-10-01T09:00:00.000Z') });
    const wired = wireIntakeDurability(LEDGER_ON, makeMockLogger());
    const id = wired.ledger?.record('ACME-1', workItemRecord(makeMockWorkItem(), 'webhook')) ?? '';
    wired.ledger?.claim(id);
    wired.ledger?.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 12);
    vi.setSystemTime(new Date('2026-10-11T09:00:00.000Z'));
    wired.ledger?.finish(id, 'done', undefined, 'pull request https://example.test/acme/widgets/pull/7');
    vi.setSystemTime(new Date('2026-11-05T09:00:00.000Z'));

    vi.advanceTimersByTime(SIX_HOURS_MS);
    const from = '2026-09-06T15:00:00.000Z';
    const to = '2026-11-05T15:00:00.000Z';
    const summary = summariseMetrics({ from: new Date(from), to: new Date(to), days: 60, jobs: wired.ledger?.createdBetween(from, to), events: [], eventsTruncated: false, costs: [], steers: wired.ledger?.steersBetween(from, to) });

    expect(summary.autonomy).toEqual({ finished: 1, handsOff: 0, rate: 0 });
    wired.close();
  });
});

describe('wireIntakeDurability timed delivery id purge', () => {
  const IDS_ON = { ...OFF, DELIVERY_ID_TTL_MINUTES: 600, JOB_LEDGER_PURGE_HOURS: 6 };
  const HOUR_MS = 3_600_000;
  const BODY = Buffer.from('{"ticket":"ACME-7"}');

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should purge only the expired id and keep answering a repeat inside its TTL as a duplicate', () => {
    vi.useFakeTimers({ now: new Date('2026-10-01T09:00:00.000Z') });
    const wired = wireIntakeDurability(IDS_ON, makeMockLogger());
    const purge = vi.spyOn(SqliteDeliveryIdStore.prototype, 'purgeExpired');
    wired.intake.deliveryIds?.remember('jira', 'old-delivery', BODY);
    vi.advanceTimersByTime(5 * HOUR_MS);
    wired.intake.deliveryIds?.remember('jira', 'fresh-delivery', BODY);

    vi.advanceTimersByTime(7 * HOUR_MS);

    expect(purge.mock.results.map((result) => result.value)).toEqual([0, 1]);
    expect(wired.intake.deliveryIds?.check('jira', 'fresh-delivery', BODY)).toBe('duplicate');
    wired.close();
  });

  it('should stop the delivery id purge timer when the gateway shuts down', () => {
    vi.useFakeTimers();
    const wired = wireIntakeDurability(IDS_ON, makeMockLogger());
    const purge = vi.spyOn(SqliteDeliveryIdStore.prototype, 'purgeExpired');

    wired.close();
    vi.advanceTimersByTime(12 * HOUR_MS);

    expect([vi.getTimerCount(), purge.mock.calls.length]).toEqual([0, 0]);
  });

  it('should log a failed delivery id purge and run the next tick when a purge throws', () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const wired = wireIntakeDurability(IDS_ON, logger);
    const purge = vi.spyOn(SqliteDeliveryIdStore.prototype, 'purgeExpired').mockImplementation(() => {
      throw new Error('database is locked');
    });

    vi.advanceTimersByTime(12 * HOUR_MS);

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed delivery id purge failed');
    expect(purge.mock.calls.length).toBe(2);
    wired.close();
  });

  it('should start no timer when JOB_LEDGER_PURGE_HOURS is 0', () => {
    vi.useFakeTimers();
    const wired = wireIntakeDurability({ ...IDS_ON, JOB_LEDGER_PURGE_HOURS: 0 }, makeMockLogger());

    expect(vi.getTimerCount()).toBe(0);
    wired.close();
  });
});

describe('workItemRecord', () => {
  it('should tag the legacy route and keep the item and its origin as the payload', () => {
    expect(workItemRecord(makeMockWorkItem(), 'webhook')).toEqual({ source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item', item: makeMockWorkItem(), origin: 'webhook' } });
  });
});

describe('eventRecord', () => {
  it('should leave the vendor payload out when recording an event', () => {
    expect(eventRecord(makeMockWorkEvent()).payload).not.toHaveProperty('event.raw');
  });
});

describe('jobRebuilder', () => {
  it('should rebuild an old work-item row with no origin as a scan job', async () => {
    const runWorkItem = vi.fn(async () => undefined);
    const job = jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith({ kind: 'work-item', item: makeMockWorkItem() }));

    await job?.();

    expect(runWorkItem).toHaveBeenCalledWith(makeMockWorkItem(), 'scan');
  });

  it('should rebuild a webhook job as a webhook job when its row says origin webhook', async () => {
    const runWorkItem = vi.fn(async () => undefined);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith(workItemRecord(makeMockWorkItem(), 'webhook').payload))?.();

    expect(runWorkItem).toHaveBeenCalledWith(makeMockWorkItem(), 'webhook');
  });

  it('should rebuild a scan job as a scan job when its row says origin scan', async () => {
    const runWorkItem = vi.fn(async () => undefined);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith(workItemRecord(makeMockWorkItem(), 'scan').payload))?.();

    expect(runWorkItem).toHaveBeenCalledWith(makeMockWorkItem(), 'scan');
  });

  it('should rebuild a job as a scan job when its origin is a value it does not know', async () => {
    const runWorkItem = vi.fn(async () => undefined);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith({ kind: 'work-item', item: makeMockWorkItem(), origin: 'poller' }))?.();

    expect(runWorkItem).toHaveBeenCalledWith(makeMockWorkItem(), 'scan');
  });

  it.each([[null], ['w'.repeat(500)], [7]])('should still rebuild the job as a scan job when its origin is %j', async (origin) => {
    const runWorkItem = vi.fn(async () => undefined);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith({ kind: 'work-item', item: makeMockWorkItem(), origin }))?.();

    expect(runWorkItem).toHaveBeenCalledWith(makeMockWorkItem(), 'scan');
  });

  it('should rebuild a plan resume job as recovered, so it may run again after its own claim', async () => {
    const runPlanResume = vi.fn(async () => undefined);

    await jobRebuilder({ runWorkItem: vi.fn(), runEvent: vi.fn(), runPlanResume })(rowWith(planResumeRecord('ticket-to-pr:PROJ-1:abcd1234', 'PROJ-1').payload))?.();

    expect(runPlanResume).toHaveBeenCalledWith('ticket-to-pr:PROJ-1:abcd1234', true);
  });

  it('should not rebuild a plan resume job when the gateway has no resume runner', () => {
    expect(jobRebuilder({ runWorkItem: vi.fn(), runEvent: vi.fn() })(rowWith(planResumeRecord('ticket-to-pr:PROJ-1:abcd1234', 'PROJ-1').payload))).toBeUndefined();
  });

  it('should rebuild an event job with no raw payload', async () => {
    const runEvent = vi.fn(async () => undefined);
    const job = jobRebuilder({ runWorkItem: vi.fn(), runEvent })(rowWith(eventRecord(makeMockWorkEvent()).payload));

    await job?.();

    expect(runEvent).toHaveBeenCalledWith({ ...makeMockWorkEvent(), raw: undefined });
  });

  it('should return undefined when the stored payload has an unknown shape', () => {
    expect(jobRebuilder({ runWorkItem: vi.fn(), runEvent: vi.fn() })(rowWith({ kind: 'mystery' }))).toBeUndefined();
  });
});

describe('a legacy route item with its tracker address', () => {
  const ITEM: WorkItem = { ...makeMockWorkItem(), id: 'SHOP-12', origin: 'https://acme-widgets.tracker.example/browse/SHOP-12' };

  it('should read the origin back when the job is rebuilt after a restart', async () => {
    const runWorkItem = vi.fn(async () => undefined);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith(workItemRecord(ITEM, 'webhook').payload))?.();

    expect(runWorkItem).toHaveBeenCalledWith(ITEM, 'webhook');
  });

  it('should post the result on the ticket when a recovered job finishes', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const ticket: TicketPort = { id: 'fake', create: vi.fn() as TicketPort['create'], update: vi.fn(), transition: vi.fn(), comment };
    const writeBacks = buildWriteBacks({ TICKET_WRITE_BACK: 'on', TICKET_ADAPTER: 'jira', TICKET_URL: 'https://acme-widgets.tracker.example' }, ticket, makeMockLogger());
    const runWorkItem = afterRun(async (_item: WorkItem) => ({ status: 'no_changes', ticketId: 'SHOP-12' }), writeBacks.workItem);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith(JSON.parse(JSON.stringify(workItemRecord(ITEM, 'webhook').payload))))?.();

    expect(comment).toHaveBeenCalledWith('SHOP-12', 'Update from the software factory:\n\nResult: no changes were needed.');
  });
});

describe('alreadyRecordedFor', () => {
  it('should look back over the delivery-id window when both stores are on', () => {
    const hasKeySince = vi.fn(() => true);

    expect(alreadyRecordedFor({ hasKeySince }, 60, () => new Date('2026-10-22T09:00:00.000Z'))?.('teams:1792659500100')).toBe(true);
    expect(hasKeySince).toHaveBeenCalledWith('teams:1792659500100', '2026-10-22T08:00:00.000Z');
  });

  it('should give no check when the ledger is off or the window is 0', () => {
    expect([alreadyRecordedFor(undefined, 60), alreadyRecordedFor({ hasKeySince: () => true }, 0)]).toEqual([undefined, undefined]);
  });
});
