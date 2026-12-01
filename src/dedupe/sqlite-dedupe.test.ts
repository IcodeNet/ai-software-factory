import { describe, expect, it } from 'vitest';
import { SqliteDedupeStore, storedFingerprint } from './sqlite-dedupe';

function storeAt(clock: { now: Date }) {
  return new SqliteDedupeStore(':memory:', { windowMinutes: 30, now: () => clock.now });
}

describe('SqliteDedupeStore', () => {
  it('should accept a fingerprint when it is seen for the first time', () => {
    const store = storeAt({ now: new Date('2026-10-22T09:00:00.000Z') });

    expect(store.claim('fp-1', 'evt-1')).toEqual({ duplicate: false });
  });

  it('should report the first event when the same fingerprint repeats inside the window', () => {
    const clock = { now: new Date('2026-10-22T09:00:00.000Z') };
    const store = storeAt(clock);
    store.claim('fp-1', 'evt-1');
    clock.now = new Date('2026-10-22T09:10:00.000Z');

    expect(store.claim('fp-1', 'evt-2')).toEqual({ duplicate: true, firstEventId: 'evt-1', firstSeenAt: '2026-10-22T09:00:00.000Z', duplicates: 1 });
  });

  it('should accept the fingerprint again when the window has passed', () => {
    const clock = { now: new Date('2026-10-22T09:00:00.000Z') };
    const store = storeAt(clock);
    store.claim('fp-1', 'evt-1');
    clock.now = new Date('2026-10-22T09:31:00.000Z');

    expect(store.claim('fp-1', 'evt-3')).toEqual({ duplicate: false });
  });

  it('should delete expired rows when purge runs', () => {
    const clock = { now: new Date('2026-10-22T09:00:00.000Z') };
    const store = storeAt(clock);
    store.claim('fp-1', 'evt-1');
    clock.now = new Date('2026-10-22T10:00:00.000Z');

    expect(store.purgeExpired()).toBe(1);
  });
});

describe('storedFingerprint', () => {
  it('should keep a plain fingerprint unchanged when it holds no secret', () => {
    expect(storedFingerprint('sentry:issue:12345')).toBe('sentry:issue:12345');
  });

  it('should mask a secret when a sender put one in its own fingerprint', () => {
    expect(storedFingerprint('generic-json:token=abcdef123456')).toBe('generic-json:token=[redacted]');
  });
});
