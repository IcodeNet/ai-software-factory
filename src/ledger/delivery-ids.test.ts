import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hashDeliveryBody, hashDeliveryId, SqliteDeliveryIdStore } from './delivery-ids';

const BODY = Buffer.from('{"a":1}');
const OTHER_BODY = Buffer.from('{"a":2}');

function storeAt(clock: { now: Date }) {
  return new SqliteDeliveryIdStore(':memory:', { ttlMinutes: 60, now: () => clock.now });
}

describe('SqliteDeliveryIdStore', () => {
  it('should report an id as new when it was never remembered', () => {
    const store = storeAt({ now: new Date('2026-10-22T09:00:00.000Z') });

    expect(store.check('jira', 'abc-1', BODY)).toBe('new');
  });

  it('should report a duplicate when the same id repeats with the same body inside the TTL', () => {
    const clock = { now: new Date('2026-10-22T09:00:00.000Z') };
    const store = storeAt(clock);
    store.remember('jira', 'abc-1', BODY);
    clock.now = new Date('2026-10-22T09:59:00.000Z');

    expect(store.check('jira', 'abc-1', BODY)).toBe('duplicate');
  });

  it('should report a conflict when the same id repeats with a different body inside the TTL', () => {
    const store = storeAt({ now: new Date('2026-10-22T09:00:00.000Z') });
    store.remember('jira', 'abc-1', BODY);

    expect(store.check('jira', 'abc-1', OTHER_BODY)).toBe('conflict');
  });

  it('should report an id as new when the TTL has passed', () => {
    const clock = { now: new Date('2026-10-22T09:00:00.000Z') };
    const store = storeAt(clock);
    store.remember('jira', 'abc-1', BODY);
    clock.now = new Date('2026-10-22T10:01:00.000Z');

    expect(store.check('jira', 'abc-1', OTHER_BODY)).toBe('new');
  });

  it('should keep the same id apart when it comes from another source', () => {
    const store = storeAt({ now: new Date('2026-10-22T09:00:00.000Z') });
    store.remember('jira', 'abc-1', BODY);

    expect(store.check('github-issues', 'abc-1', OTHER_BODY)).toBe('new');
  });

  it('should delete expired ids when purge runs', () => {
    const clock = { now: new Date('2026-10-22T09:00:00.000Z') };
    const store = storeAt(clock);
    store.remember('jira', 'abc-1', BODY);
    clock.now = new Date('2026-10-22T11:00:00.000Z');

    expect(store.purgeExpired()).toBe(1);
  });

  it('should treat a row made before bodies were hashed as a duplicate and add the column when the store opens an old table', () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'delivery-'));
    const file = path.join(dir, 'old.db');
    const old = new Database(file);
    old.exec('CREATE TABLE delivery_ids (id_hash TEXT PRIMARY KEY, first_seen_at TEXT NOT NULL, expires_at_ms INTEGER NOT NULL)');
    old.prepare('INSERT INTO delivery_ids VALUES (?, ?, ?)').run(hashDeliveryId('jira', 'abc-1'), '2026-10-22T09:00:00.000Z', Date.parse('2026-10-22T10:00:00.000Z'));
    old.close();

    const store = new SqliteDeliveryIdStore(file, { ttlMinutes: 60, now: () => new Date('2026-10-22T09:30:00.000Z') });

    expect(store.check('jira', 'abc-1', OTHER_BODY)).toBe('duplicate');
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('hashDeliveryId', () => {
  it('should return a sha256 hex digest that does not contain the id when hashing', () => {
    expect(hashDeliveryId('jira', 'abc-1')).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDeliveryId('jira', 'abc-1')).not.toContain('abc-1');
  });
});

describe('hashDeliveryBody', () => {
  it('should return a sha256 hex digest that does not contain the body when hashing', () => {
    expect(hashDeliveryBody(Buffer.from('secret-body-text'))).toMatch(/^[0-9a-f]{64}$/);
    expect(hashDeliveryBody(Buffer.from('secret-body-text'))).not.toContain('secret-body-text');
  });
});
