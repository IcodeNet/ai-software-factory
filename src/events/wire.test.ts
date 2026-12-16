import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../config/env';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { SqliteEventLog } from './sqlite-event-log';
import { wireIntakeExtras, type IntakeExtras } from './wire';

const BASE = { WEBHOOK_SECRET: 'test-secret-0123456789', SQLITE_DB_PATH: ':memory:' };
const INVENTED_READ_VALUE = 'read-token-0123456789';
const SHIPPED_DIR = path.resolve(__dirname, '../../templates');

describe('wireIntakeExtras', () => {
  let extras: IntakeExtras | undefined;

  afterEach(() => {
    extras?.close();
    extras = undefined;
  });

  it('should leave templates and event routes off when neither setting is configured', () => {
    extras = wireIntakeExtras(loadConfig(BASE), makeMockLogger());

    expect(extras.templates).toBeUndefined();
    expect(extras.events).toBeUndefined();
  });

  it('should load templates and enable the routes when both settings are configured', () => {
    extras = wireIntakeExtras(loadConfig({ ...BASE, TICKET_TEMPLATE_DIR: SHIPPED_DIR, EVENTS_READ_TOKEN: INVENTED_READ_VALUE }), makeMockLogger());

    expect(Object.keys(extras.templates ?? {}).sort()).toEqual(['defect', 'signal', 'ticket']);
    expect(extras.events?.readToken).toBe('read-token-0123456789');
  });

  it('should throw at startup when the template folder does not exist', () => {
    expect(() => wireIntakeExtras(loadConfig({ ...BASE, TICKET_TEMPLATE_DIR: '/no/such/folder' }), makeMockLogger())).toThrow('folder cannot be read');
  });
});

describe('wireIntakeExtras timed run event purge', () => {
  const SIX_HOURS_MS = 21_600_000;
  let extras: IntakeExtras | undefined;

  afterEach(() => {
    extras?.close();
    extras = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('should purge an old run event on the next tick when the gateway keeps running past the window', () => {
    vi.useFakeTimers({ now: new Date('2026-10-01T09:00:00.000Z') });
    extras = wireIntakeExtras(loadConfig(BASE), makeMockLogger());
    extras.eventLog.emit({ type: 'run.started', runId: 'run-acme-1', workflow: 'ticket-to-pr' });
    vi.setSystemTime(new Date('2026-11-01T09:00:00.000Z'));

    const beforeTick = extras.eventLog.since(0, 10).length;
    vi.advanceTimersByTime(SIX_HOURS_MS);

    expect([beforeTick, extras.eventLog.since(0, 10).length]).toEqual([1, 0]);
  });

  it('should stop the run event purge timer when the gateway shuts down', () => {
    vi.useFakeTimers();
    const wired = wireIntakeExtras(loadConfig(BASE), makeMockLogger());
    const purge = vi.spyOn(SqliteEventLog.prototype, 'purgeExpired');

    wired.close();
    vi.advanceTimersByTime(SIX_HOURS_MS * 2);

    expect([vi.getTimerCount(), purge.mock.calls.length]).toEqual([0, 0]);
  });

  it('should log a failed run event purge and run the next tick when a purge throws', () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    extras = wireIntakeExtras(loadConfig(BASE), logger);
    const purge = vi.spyOn(SqliteEventLog.prototype, 'purgeExpired').mockImplementation(() => {
      throw new Error('database is locked');
    });

    vi.advanceTimersByTime(SIX_HOURS_MS * 2);

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed run event purge failed');
    expect(purge.mock.calls.length).toBe(2);
  });

  it('should start no timer when JOB_LEDGER_PURGE_HOURS is 0', () => {
    vi.useFakeTimers();
    extras = wireIntakeExtras(loadConfig({ ...BASE, JOB_LEDGER_PURGE_HOURS: '0' }), makeMockLogger());

    expect(vi.getTimerCount()).toBe(0);
  });
});
