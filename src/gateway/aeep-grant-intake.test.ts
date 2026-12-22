import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AEEP_GRANT_MAX_SKEW_MS, AeepGrantIntakeCore, canonicalGrantBytes, type AeepGrantMessage } from './aeep-grant-intake';
import { AeepPrGateway, canonicalRevocationBytes, type AeepEffectPort, type AeepEffectStep } from './aeep-pr-gateway';
import { FakeClock, makeDispatch, sha } from './__mocks__/makeMockAeepGateway.mock';
import { AEEP_MAX_FENCE, SqliteJobLedger } from '../ledger/job-ledger';

const commit = 'b'.repeat(40);
const key = 'fake-test-key';
const sign = (m: Omit<AeepGrantMessage, 'signature'>) => sha(key + canonicalGrantBytes(m));
const authenticator = { verify: async (m: AeepGrantMessage) => m.signature === sign(m) };

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dbFile = () => { const d = mkdtempSync(path.join(tmpdir(), 'aeep-grant-')); dirs.push(d); return path.join(d, 'ledger.db'); };

/** A ledger with generation 1 of `gw-task` reserved, a gateway over it, and a grant intake on the same ledger and clock. */
function setup(file = ':memory:') {
  const dispatch = makeDispatch('gw-task', 1);
  const ledger = new SqliteJobLedger(file, { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: 'gw-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const clock = new FakeClock();
  const call = vi.fn(async (_step: AeepEffectStep) => {});
  const effect: AeepEffectPort = { readiness: () => ({ ready: true }), steps: ['push-ref', 'open-pull-request', 'read-back'],
    call: (step) => call(step) };
  const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, effect, clock);
  const intake = new AeepGrantIntakeCore(ledger, authenticator, clock);
  const grant = (over: Partial<Omit<AeepGrantMessage, 'signature'>> = {}): AeepGrantMessage => {
    const base = { taskId: 'gw-task', fence: 2, issuedAtMs: clock.nowMs(), ...over };
    return { ...base, signature: sign(base) };
  };
  return { dispatch, ledger, clock, call, gateway, intake, grant };
}

describe('grant intake and the fence generations (ADR 0139 Decision 3, Fence)', () => {
  it('should make the start refuse an older generation when a newer grant is recorded', async () => {
    const { dispatch, ledger, gateway, intake, grant, call } = setup();
    try {
      expect(await intake.observe(grant({ fence: 2 }))).toEqual({ status: 'recorded' });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepFence('gw-task', 2)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should leave the current generation free to start when its own grant is recorded', async () => {
    const { dispatch, ledger, gateway, intake, grant } = setup();
    try {
      expect(await intake.observe(grant({ fence: 1 }))).toEqual({ status: 'recorded' });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'calls-finished', callsMade: 3 });
    } finally { ledger.close(); }
  });

  it('should stop the next call when a newer grant is recorded between calls', async () => {
    const { dispatch, ledger, gateway, intake, grant, call } = setup();
    try {
      call.mockImplementationOnce(async () => { await intake.observe(grant({ fence: 2 })); });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 1 });
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ fence: 1, endReason: 'revoked' });
    } finally { ledger.close(); }
  });

  it('should keep a recorded grant after a restart on a file-backed ledger', async () => {
    const file = dbFile();
    const first = setup(file);
    await first.intake.observe(first.grant({ fence: 3 }));
    first.ledger.close();
    const second = new SqliteJobLedger(file, { newId: () => 'job-2' });
    try {
      expect(second.readAeepFence('gw-task', 2)).toBe('stale');
      expect(second.readAeepFence('gw-task', 3)).toBe('ok');
    } finally { second.close(); }
  });

  it('should not touch another task when a grant names a different task', async () => {
    const { ledger, intake, grant } = setup();
    try {
      expect(await intake.observe(grant({ taskId: 'other-task', fence: 7 }))).toEqual({ status: 'recorded' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });
});

describe('stale grants and replay', () => {
  it('should refuse a stale grant and keep the higher generation', async () => {
    const { ledger, intake, grant } = setup();
    try {
      await intake.observe(grant({ fence: 3 }));
      expect(await intake.observe(grant({ fence: 2 }))).toEqual({ status: 'refused', reason: 'stale-grant' });
      expect(ledger.readAeepFence('gw-task', 3)).toBe('ok');
      expect(ledger.readAeepFence('gw-task', 2)).toBe('stale');
    } finally { ledger.close(); }
  });

  it('should refuse a grant at or below a revoked generation and never clear the revocation', async () => {
    const { ledger, intake, grant } = setup();
    try {
      ledger.revokeAeepFence('gw-task', 2, 'n-1', 1);
      expect(await intake.observe(grant({ fence: 2 }))).toEqual({ status: 'refused', reason: 'revoked' });
      expect(await intake.observe(grant({ fence: 1 }))).toEqual({ status: 'refused', reason: 'revoked' });
      expect(ledger.readAeepFence('gw-task', 2)).toBe('revoked');
      expect(await intake.observe(grant({ fence: 3 }))).toEqual({ status: 'recorded' });
    } finally { ledger.close(); }
  });

  it('should record a replayed grant again without moving the fence', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const message = grant({ fence: 2 });
      expect(await intake.observe(message)).toEqual({ status: 'recorded' });
      expect(await intake.observe(message)).toEqual({ status: 'recorded' });
      expect(ledger.readAeepFence('gw-task', 2)).toBe('ok');
      expect(ledger.readAeepFence('gw-task', 1)).toBe('stale');
    } finally { ledger.close(); }
  });

  it('should refuse an older grant replayed after a newer one', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const older = grant({ fence: 2 });
      await intake.observe(older);
      await intake.observe(grant({ fence: 4 }));
      expect(await intake.observe(older)).toEqual({ status: 'refused', reason: 'stale-grant' });
      expect(ledger.readAeepFence('gw-task', 4)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should refuse an older grant replayed after a revocation', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const message = grant({ fence: 2 });
      await intake.observe(message);
      ledger.revokeAeepFence('gw-task', 2, 'n-1', 1);
      expect(await intake.observe(message)).toEqual({ status: 'refused', reason: 'revoked' });
      expect(ledger.readAeepFence('gw-task', 2)).toBe('revoked');
    } finally { ledger.close(); }
  });
});

describe('grant intake authentication and failing closed', () => {
  it('should reject an unauthenticated or tampered grant and change nothing', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const good = grant({ fence: 2 });
      expect(await intake.observe({ ...good, signature: 'forged' })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(await intake.observe({ ...good, fence: 9 })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a revocation signature presented as a grant', async () => {
    const { ledger, intake, clock } = setup();
    try {
      const fields = { taskId: 'gw-task', fence: 2, issuedAtMs: clock.nowMs() };
      const revocationSignature = sha(key + canonicalRevocationBytes({ ...fields, nonce: 'n-1' }));
      expect(await intake.observe({ ...fields, signature: revocationSignature })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(canonicalGrantBytes(fields)).toBe('["aeep-grant-v1","gw-task",2,1000000]');
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a grant when the authentication check throws', async () => {
    const { ledger, clock, grant } = setup();
    try {
      const intake = new AeepGrantIntakeCore(ledger, { verify: async () => { throw new Error('verifier down'); } }, clock);
      expect(await intake.observe(grant())).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a correctly signed grant that is too old or dated far in the future', async () => {
    const { ledger, intake, grant, clock } = setup();
    try {
      expect(await intake.observe(grant({ issuedAtMs: clock.nowMs() - 10 * 60_000 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(await intake.observe(grant({ issuedAtMs: clock.nowMs() + 10 * 60_000 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(AEEP_GRANT_MAX_SKEW_MS).toBe(300_000);
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should record a grant exactly at the age limit and reject one a millisecond past it', async () => {
    const { ledger, intake, grant, clock } = setup();
    try {
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: clock.nowMs() - 300_001 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: clock.nowMs() - 300_000 }))).toEqual({ status: 'recorded' });
    } finally { ledger.close(); }
  });

  it('should reject, not record, a grant when the clock reading is not a number', async () => {
    const { ledger, grant } = setup();
    try {
      const brokenClock = new FakeClock();
      brokenClock.nowMs = () => Number.NaN;
      const intake = new AeepGrantIntakeCore(ledger, authenticator, brokenClock);
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: 0 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should answer unavailable, not throw or record, when the clock throws', async () => {
    const { ledger, grant } = setup();
    try {
      const brokenClock = new FakeClock();
      brokenClock.nowMs = () => { throw new Error('clock broke'); };
      const intake = new AeepGrantIntakeCore(ledger, authenticator, brokenClock);
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: 0 }))).toEqual({ status: 'unavailable' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a grant when the authentication check answers something other than true', async () => {
    const { ledger, clock, grant } = setup();
    try {
      const verify = async () => 'false' as unknown as boolean;
      const intake = new AeepGrantIntakeCore(ledger, { verify }, clock);
      expect(await intake.observe(grant())).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a malformed grant before the authentication check', async () => {
    const { ledger, clock, grant } = setup();
    try {
      const verify = vi.fn(async () => true);
      const intake = new AeepGrantIntakeCore(ledger, { verify }, clock);
      expect(await intake.observe(grant({ fence: 0 }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ fence: AEEP_MAX_FENCE + 1 }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ fence: 1.5 }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ taskId: ' gw-task ' }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ taskId: '' }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ issuedAtMs: Number.NaN }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(null as unknown as AeepGrantMessage)).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(verify).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should report unavailable, not recorded, when the ledger is down', async () => {
    const { clock, grant, ledger } = setup();
    ledger.close();
    const intake = new AeepGrantIntakeCore({ observeAeepGrant: () => { throw new Error('database is locked'); } }, authenticator, clock);
    expect(await intake.observe(grant())).toEqual({ status: 'unavailable' });
  });
});
