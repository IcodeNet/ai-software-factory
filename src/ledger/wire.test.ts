import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { buildWriteBacks, afterRun } from '../gateway/write-back';
import type { TicketPort } from '../ports/ticket';
import type { WorkItem } from '../ports/work-item';
import { eventRecord, jobRebuilder, wireIntakeDurability, workItemRecord } from './wire';
import type { JobRow } from './job-ledger';

const OFF = { SQLITE_DB_PATH: ':memory:', SQLITE_JOURNAL_MODE: 'WAL' as const, JOB_LEDGER_ENABLED: false, JOB_LEDGER_RETENTION_DAYS: 30, DELIVERY_ID_TTL_MINUTES: 0, WEBHOOK_RATE_LIMIT_PER_MINUTE: 0, WEBHOOK_MAX_AGE_SECONDS: 0 };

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

describe('workItemRecord', () => {
  it('should tag the legacy route and keep the item as the payload', () => {
    expect(workItemRecord(makeMockWorkItem())).toEqual({ source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item', item: makeMockWorkItem() } });
  });
});

describe('eventRecord', () => {
  it('should leave the vendor payload out when recording an event', () => {
    expect(eventRecord(makeMockWorkEvent()).payload).not.toHaveProperty('event.raw');
  });
});

describe('jobRebuilder', () => {
  it('should rebuild a work-item job that runs the ticket pipeline', async () => {
    const runWorkItem = vi.fn(async () => undefined);
    const job = jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith({ kind: 'work-item', item: makeMockWorkItem() }));

    await job?.();

    expect(runWorkItem).toHaveBeenCalledWith(makeMockWorkItem());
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

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith(workItemRecord(ITEM).payload))?.();

    expect(runWorkItem).toHaveBeenCalledWith(ITEM);
  });

  it('should post the result on the ticket when a recovered job finishes', async () => {
    const comment = vi.fn(async () => ({ commentId: 'c-1' }));
    const ticket: TicketPort = { id: 'fake', create: vi.fn() as TicketPort['create'], update: vi.fn(), transition: vi.fn(), comment };
    const writeBacks = buildWriteBacks({ TICKET_WRITE_BACK: 'on', TICKET_ADAPTER: 'jira', TICKET_URL: 'https://acme-widgets.tracker.example' }, ticket, makeMockLogger());
    const runWorkItem = afterRun(async (_item: WorkItem) => ({ status: 'no_changes', ticketId: 'SHOP-12' }), writeBacks.workItem);

    await jobRebuilder({ runWorkItem, runEvent: vi.fn() })(rowWith(JSON.parse(JSON.stringify(workItemRecord(ITEM).payload))))?.();

    expect(comment).toHaveBeenCalledWith('SHOP-12', 'Update from the software factory:\n\nResult: no changes were needed.');
  });
});
