import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { purgeExpiredSignals, RiskSignalStore, startSignalPurge, type StoredSignal } from './signal-store';

const NOW = () => new Date('2026-10-31T00:00:00.000Z');

function signal(overrides: Partial<StoredSignal> = {}): StoredSignal {
  return { id: 'sig-1', project: 'acme-widgets', correlationId: 'scan-1', source: 'file', title: 'Supplier slip', excerpt: 'Supplier is three weeks late.', collectedAt: '2026-10-30T00:00:00.000Z', ...overrides };
}

describe('RiskSignalStore', () => {
  it('should mask text again when a caller saves an unmasked excerpt', () => {
    const store = new RiskSignalStore(':memory:', { now: NOW });
    store.save([signal({ excerpt: 'Write to lead@example.test about it.' })]);

    expect(store.list('acme-widgets')[0]?.excerpt).toBe('Write to [redacted] about it.');
  });

  it('should ignore a repeat id when the same signal is saved twice', () => {
    const store = new RiskSignalStore(':memory:', { now: NOW });

    expect(store.save([signal(), signal()])).toBe(1);
  });

  it('should purge only signals older than the retention window when purge runs', () => {
    const store = new RiskSignalStore(':memory:', { now: NOW });
    store.save([signal({ id: 'old', collectedAt: '2026-09-01T00:00:00.000Z' }), signal({ id: 'new' })]);

    expect(store.purgeOlderThan(30)).toBe(1);
    expect(store.list('acme-widgets').map((item) => item.id)).toEqual(['new']);
  });

  it('should log the purge in the audit trail when nothing was removed', () => {
    const store = new RiskSignalStore(':memory:', { now: NOW });
    store.purgeOlderThan(30);

    expect(store.audit('retention')).toEqual([{ when: '2026-10-31T00:00:00.000Z', who: 'system', correlationId: 'retention', action: 'purge', subject: 'risk_signals', detail: 'removed 0 signal(s) collected before 2026-10-01T00:00:00.000Z (retention 30 day(s))' }]);
  });

  it('should refuse a retention of zero days when purge is called', () => {
    expect(() => new RiskSignalStore(':memory:').purgeOlderThan(0)).toThrow(RangeError);
  });

  it('should refuse to delete audit rows when someone tries to rewrite history', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-store-'));
    const file = path.join(dir, 'factory.db');
    const store = new RiskSignalStore(file, { now: NOW });
    store.purgeOlderThan(30);
    store.close();
    const raw = new Database(file);

    expect(() => raw.prepare('DELETE FROM risk_audit').run()).toThrow('risk_audit is append-only');
    raw.close();
  });

  it('should open beside the gate tables when both share one database file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'risk-store-'));
    const file = path.join(dir, 'factory.db');
    const gates = new SqliteGateStore(file);
    const store = new RiskSignalStore(file, { now: NOW });
    store.save([signal()]);

    expect(gates.isHealthy()).toBe(true);
    expect(store.count()).toBe(1);
    gates.close();
    store.close();
  });
});

describe('purgeExpiredSignals', () => {
  it('should log the count and retention when the startup purge runs', () => {
    const info = vi.fn();

    purgeExpiredSignals({ purgeOlderThan: () => 3 }, 30, { info });

    expect(info).toHaveBeenCalledWith({ removed: 3, retentionDays: 30 }, 'risk signal retention purge complete');
  });
});

describe('startSignalPurge', () => {
  const SIX_HOURS_MS = 21_600_000;

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should purge once at startup and once per interval when the purge hours are above 0', () => {
    vi.useFakeTimers();
    const purgeOlderThan = vi.fn(() => 0);
    const stop = startSignalPurge({ purgeOlderThan }, 30, 6, makeMockLogger());

    vi.advanceTimersByTime(SIX_HOURS_MS * 2);
    stop();

    expect(purgeOlderThan.mock.calls).toEqual([[30], [30], [30]]);
  });

  it('should delete an expired signal on a tick and keep an unexpired one when the gateway keeps running', () => {
    vi.useFakeTimers({ now: new Date('2026-10-01T09:00:00.000Z') });
    const store = new RiskSignalStore(':memory:');
    const stop = startSignalPurge(store, 30, 6, makeMockLogger());
    store.save([signal({ id: 'old', collectedAt: '2026-10-01T08:00:00.000Z' }), signal({ id: 'recent', collectedAt: '2026-10-25T00:00:00.000Z' })]);
    vi.setSystemTime(new Date('2026-11-01T03:00:00.000Z'));

    vi.advanceTimersByTime(SIX_HOURS_MS);
    stop();

    expect(store.list('acme-widgets').map((item) => item.id)).toEqual(['recent']);
    store.close();
  });

  it('should run no more purges when stopped and should not throw when stopped twice', () => {
    vi.useFakeTimers();
    const purgeOlderThan = vi.fn(() => 0);
    const stop = startSignalPurge({ purgeOlderThan }, 30, 6, makeMockLogger());

    stop();
    stop();
    vi.advanceTimersByTime(SIX_HOURS_MS * 2);

    expect([vi.getTimerCount(), purgeOlderThan.mock.calls.length]).toEqual([0, 1]);
  });

  it('should log a failed tick and run the next tick when a purge throws', () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const purgeOlderThan = vi.fn(() => 0);
    const stop = startSignalPurge({ purgeOlderThan }, 30, 6, logger);
    purgeOlderThan.mockImplementationOnce(() => {
      throw new Error('database is locked');
    });

    vi.advanceTimersByTime(SIX_HOURS_MS * 2);
    stop();

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed risk signal purge failed');
    expect(purgeOlderThan.mock.calls.length).toBe(3);
  });

  it('should purge at startup and start no timer when the purge hours are 0', () => {
    vi.useFakeTimers();
    const purgeOlderThan = vi.fn(() => 0);

    startSignalPurge({ purgeOlderThan }, 30, 0, makeMockLogger());

    expect([vi.getTimerCount(), purgeOlderThan.mock.calls.length]).toEqual([0, 1]);
  });
});
