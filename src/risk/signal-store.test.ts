import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { purgeExpiredSignals, RiskSignalStore, type StoredSignal } from './signal-store';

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
