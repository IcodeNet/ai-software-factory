import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockWorkItem } from '../ports/__mocks__/makeMockWorkItem.mock';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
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
