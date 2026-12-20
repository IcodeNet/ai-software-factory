import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { AEEP_REVOCATION_MAX_SKEW_MS, AEEP_REVOCATION_NONCE_RETENTION_MS, AeepRevocationCore, canonicalRevocationBytes, type GatewayClock } from '../gateway/aeep-pr-gateway';
import { SqliteJobLedger, type AeepCloseClaimState } from './job-ledger';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const db = (ledger: SqliteJobLedger): Database.Database => (ledger as unknown as { db: Database.Database }).db;
const RETAIN = AEEP_REVOCATION_NONCE_RETENTION_MS;

describe('spent revocation nonce pruning', () => {
  it('should keep a nonce for twice the message-age limit', () => {
    expect(RETAIN).toBe(2 * AEEP_REVOCATION_MAX_SKEW_MS);
    expect(RETAIN).toBe(10 * 60 * 1000);
  });

  it('should never prune a nonce inside the window, so a replay in it is still recognised', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      expect(ledger.revokeAeepFence('t', 1, 'n1', 1_000).kind).toBe('revoked');
      expect(ledger.pruneAeepRevocationNonces(1_000 + RETAIN - 1, RETAIN, 100)).toBe(0);
      expect(ledger.pruneAeepRevocationNonces(1_000 + RETAIN, RETAIN, 100)).toBe(0);
      expect(ledger.revokeAeepFence('t', 1, 'n1', 1_000 + RETAIN).kind).toBe('replayed');
      expect(ledger.countAeepRevocationNonces()).toBe(1);
    } finally { ledger.close(); }
  });

  it('should prune a nonce once it is older than the window, and the fence stays revoked', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      ledger.revokeAeepFence('t', 1, 'n1', 1_000);
      expect(ledger.pruneAeepRevocationNonces(1_000 + RETAIN + 1, RETAIN, 100)).toBe(1);
      expect(ledger.countAeepRevocationNonces()).toBe(0);
      expect(ledger.readAeepFence('t', 1)).toBe('revoked');
      // The forgotten nonce reads as new; the repeat raises the same fence again, which changes nothing.
      expect(ledger.revokeAeepFence('t', 1, 'n1', 1_000 + RETAIN + 2).kind).toBe('revoked');
      expect(ledger.readAeepFence('t', 1)).toBe('revoked');
    } finally { ledger.close(); }
  });

  it('should delete the oldest nonces first and no more than the limit', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      for (let i = 0; i < 5; i += 1) ledger.revokeAeepFence('t', 1, `n${i}`, 1_000 + i);
      ledger.revokeAeepFence('t', 1, 'recent', 1_000 + RETAIN * 5);
      expect(ledger.pruneAeepRevocationNonces(1_000 + RETAIN * 5, RETAIN, 2)).toBe(2);
      expect(ledger.countAeepRevocationNonces()).toBe(4);
      expect(ledger.revokeAeepFence('t', 1, 'n0', 1_000 + RETAIN * 5).kind).toBe('revoked'); // oldest two are gone
      expect(ledger.revokeAeepFence('t', 1, 'n1', 1_000 + RETAIN * 5).kind).toBe('revoked');
      expect(ledger.revokeAeepFence('t', 1, 'n4', 1_000 + RETAIN * 5).kind).toBe('replayed'); // the rest remain
      expect(ledger.pruneAeepRevocationNonces(1_000 + RETAIN * 5, RETAIN, 100)).toBe(3); // n2, n3, n4 are old; n0 and n1 came back as new
      expect(ledger.revokeAeepFence('t', 1, 'recent', 1_000 + RETAIN * 5).kind).toBe('replayed');
    } finally { ledger.close(); }
  });

  it('should refuse a request it cannot trust, without deleting', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      ledger.revokeAeepFence('t', 1, 'n1', 1);
      for (const [now, retain, limit] of [[Number.NaN, RETAIN, 1], [1e12, 0, 1], [1e12, -1, 1], [1e12, Number.NaN, 1], [1e12, Number.POSITIVE_INFINITY, 1], [1e12, RETAIN, 0], [1e12, RETAIN, 1.5], [1e12, RETAIN, -1]] as const) {
        expect(() => ledger.pruneAeepRevocationNonces(now, retain, limit)).toThrow('Invalid prune request');
      }
      expect(ledger.countAeepRevocationNonces()).toBe(1);
    } finally { ledger.close(); }
  });

  it('should never forget a nonce while a message that carries it can still be accepted', async () => {
    // A message is accepted while |gateway clock - issue time| <= the limit. So the earliest it can first be accepted is
    // issue - limit, and the latest a replay can be accepted is issue + limit: the nonce must outlive both, which is 2 limits.
    const ledger = new SqliteJobLedger(':memory:');
    try {
      const issued = 50_000_000;
      const clock = { t: issued - AEEP_REVOCATION_MAX_SKEW_MS, nowMs() { return this.t; }, after: () => () => undefined } satisfies GatewayClock & { t: number };
      const sign = (m: object) => sha('k' + canonicalRevocationBytes(m as never));
      const core = new AeepRevocationCore(ledger, { verify: async m => m.signature === sign({ ...m, signature: undefined }) }, clock);
      const base = { taskId: 'gw-task', fence: 1, nonce: 'edge', issuedAtMs: issued };
      const message = { ...base, signature: sha('k' + canonicalRevocationBytes(base)) };
      expect(await core.revoke(message)).toMatchObject({ status: 'acknowledged', replayed: false }); // earliest acceptance
      clock.t = issued + AEEP_REVOCATION_MAX_SKEW_MS; // latest moment a replay is still inside the window
      expect(ledger.pruneAeepRevocationNonces(clock.t, RETAIN, 100)).toBe(0);
      expect(await core.revoke(message)).toMatchObject({ status: 'acknowledged', replayed: true });
      clock.t += 1;
      expect(await core.revoke(message)).toEqual({ status: 'rejected', reason: 'stale-message' }); // now the age check refuses it anyway
      expect(ledger.pruneAeepRevocationNonces(clock.t, RETAIN, 100)).toBe(1);
    } finally { ledger.close(); }
  });
});

describe('settled close claim pruning', () => {
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
  const keyOf = (i: number): string => i.toString(16).padStart(64, '0');
  function put(ledger: SqliteJobLedger, i: number, state: AeepCloseClaimState, settledAtMs: number | null, claimedAtMs = 10): string {
    const key = keyOf(i);
    db(ledger).prepare('INSERT INTO aeep_close_claim (dispatch_key, pull_request_number, generation, state, claimed_at_ms, settled_at_ms) VALUES (?, ?, 1, ?, ?, ?)')
      .run(key, i, state, claimedAtMs, settledAtMs);
    return key;
  }
  const states = (ledger: SqliteJobLedger): string[] => db(ledger).prepare<[], { state: string }>('SELECT state FROM aeep_close_claim ORDER BY dispatch_key').all().map(r => r.state);

  it('should delete only final claims past the retention, whatever their age', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      const at = 10 * SEVEN_DAYS;
      put(ledger, 1, 'completed', 100);
      put(ledger, 2, 'released', 100);
      put(ledger, 3, 'voided', null, 100);
      put(ledger, 4, 'held', null, 100);
      put(ledger, 5, 'closing', null, 100);
      put(ledger, 6, 'unconfirmed', 100);
      expect(ledger.pruneAeepCloseClaims(at, SEVEN_DAYS, 100)).toBe(3);
      expect(states(ledger)).toEqual(['held', 'closing', 'unconfirmed']);
    } finally { ledger.close(); }
  });

  it('should keep a final claim that settled inside the retention and delete one just past it', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      const at = 10 * SEVEN_DAYS;
      put(ledger, 1, 'completed', at - SEVEN_DAYS);
      expect(ledger.pruneAeepCloseClaims(at, SEVEN_DAYS, 100)).toBe(0);
      expect(ledger.pruneAeepCloseClaims(at + 1, SEVEN_DAYS, 100)).toBe(1);
    } finally { ledger.close(); }
  });

  it('should use the claim time for a voided claim, which has no settle time', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      const at = 10 * SEVEN_DAYS;
      put(ledger, 1, 'voided', null, at - 10);
      expect(ledger.pruneAeepCloseClaims(at, SEVEN_DAYS, 100)).toBe(0);
      put(ledger, 2, 'voided', null, 5);
      expect(ledger.pruneAeepCloseClaims(at, SEVEN_DAYS, 100)).toBe(1);
    } finally { ledger.close(); }
  });

  it('should delete the oldest first and no more than the limit', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      for (let i = 1; i <= 5; i += 1) put(ledger, i, 'completed', 100 * i);
      expect(ledger.pruneAeepCloseClaims(100 * SEVEN_DAYS, SEVEN_DAYS, 2)).toBe(2);
      const left = db(ledger).prepare<[], { pull_request_number: number }>('SELECT pull_request_number FROM aeep_close_claim ORDER BY pull_request_number').all().map(r => r.pull_request_number);
      expect(left).toEqual([3, 4, 5]);
    } finally { ledger.close(); }
  });

  it('should keep an unconfirmed claim that blocks a second close of its pull request', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      const key = put(ledger, 1, 'unconfirmed', 100);
      ledger.pruneAeepCloseClaims(100 * SEVEN_DAYS, SEVEN_DAYS, 100);
      expect(ledger.readAeepCloseClaim(key, 1)?.state).toBe('unconfirmed');
    } finally { ledger.close(); }
  });

  it('should refuse a request it cannot trust', () => {
    const ledger = new SqliteJobLedger(':memory:');
    try {
      expect(() => ledger.pruneAeepCloseClaims(1, 0, 1)).toThrow('Invalid prune request');
      expect(() => ledger.pruneAeepCloseClaims(1, 1, 0)).toThrow('Invalid prune request');
    } finally { ledger.close(); }
  });
});
