import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AEEP_IN_FLIGHT_LIMIT_MS, AEEP_STRAY_PR_WINDOW_MS, AeepPrGateway, AeepRevocationCore, canonicalRevocationBytes,
  type AeepEffectPort, type AeepEffectStep, type AeepGatewayLedger, type AeepRevocationMessage, type GatewayClock,
} from './aeep-pr-gateway';
import { parseAeepDispatch } from './aeep-receipt';
import { SqliteJobLedger } from '../ledger/job-ledger';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const commit = 'b'.repeat(40);

function makeDispatch(taskId: string, fence: number) {
  const order = { schemaVersion: 1, taskId, repository: 'example/widgets', baseSha: 'a'.repeat(40), workflow: 'ticket-to-pr',
    item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
  return parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', taskId, fence])), payloadSha256: sha(JSON.stringify(order)),
    order, lease: { taskId, workerId: 'worker-1', fence } });
}

class FakeClock implements GatewayClock {
  t = 1_000_000;
  private timers: Array<{ at: number; fire: () => void }> = [];
  nowMs() { return this.t; }
  after(ms: number, fire: () => void) {
    const entry = { at: this.t + ms, fire };
    this.timers.push(entry);
    return () => { this.timers = this.timers.filter((x) => x !== entry); };
  }
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t);
    this.timers = this.timers.filter((x) => x.at > this.t);
    due.forEach((x) => x.fire());
  }
}

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dbFile = () => { const d = mkdtempSync(path.join(tmpdir(), 'aeep-gw-')); dirs.push(d); return path.join(d, 'ledger.db'); };

function openLedger(file: string, id = 'job-1') { return new SqliteJobLedger(file, { newId: () => id }); }

function setup(opts: { file?: string; fence?: number; steps?: AeepEffectStep[]; wrap?: (l: SqliteJobLedger) => AeepGatewayLedger } = {}) {
  const fence = opts.fence ?? 1;
  const dispatch = makeDispatch('gw-task', fence);
  const ledger = openLedger(opts.file ?? ':memory:');
  ledger.reserveAeepDispatch({ taskId: 'gw-task', fence, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const clock = new FakeClock();
  const permitsCreation = vi.fn(async () => true);
  const call = vi.fn(async (_step: AeepEffectStep, _signal: AbortSignal) => {});
  const effect: AeepEffectPort = { readiness: () => ({ ready: true }), steps: opts.steps ?? ['push-ref', 'open-pull-request', 'read-back'],
    call: (step, _d, _i, signal) => call(step, signal) };
  const gateway = new AeepPrGateway(opts.wrap ? opts.wrap(ledger) : ledger, { permitsCreation }, effect, clock);
  return { dispatch, ledger, clock, permitsCreation, call, effect, gateway };
}

describe('monotonic fence in the ledger (ADR 0139 Decision 3, Fence)', () => {
  it('should refuse a lower generation than the highest seen', () => {
    const { ledger } = setup();
    try {
      expect(ledger.observeAeepGrant('gw-task', 3)).toBe('ok');
      expect(ledger.observeAeepGrant('gw-task', 2)).toBe('stale');
      expect(ledger.readAeepFence('gw-task', 2)).toBe('stale');
      expect(ledger.observeAeepGrant('gw-task', 3)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should never let a late or replayed grant clear a revocation', () => {
    const { ledger } = setup();
    try {
      ledger.revokeAeepFence('gw-task', 2, 'n-1', 1);
      expect(ledger.observeAeepGrant('gw-task', 2)).toBe('revoked');
      expect(ledger.observeAeepGrant('gw-task', 1)).toBe('revoked');
      expect(ledger.observeAeepGrant('gw-task', 3)).toBe('ok');
      expect(ledger.readAeepFence('gw-task', 2)).toBe('revoked');
    } finally { ledger.close(); }
  });

  it('should keep the fence after a restart on a file-backed ledger', () => {
    const file = dbFile();
    const first = openLedger(file);
    first.revokeAeepFence('gw-task', 4, 'n-1', 1);
    first.close();
    const second = openLedger(file);
    try {
      expect(second.readAeepFence('gw-task', 4)).toBe('revoked');
      expect(second.readAeepFence('gw-task', 3)).toBe('revoked');
      expect(second.readAeepFence('gw-task', 5)).toBe('ok');
    } finally { second.close(); }
  });
});

describe('gateway order of operations (Decision 3)', () => {
  it('should check the fence, record started with the fence copied in, then call each step in order', async () => {
    const { dispatch, ledger, gateway, call } = setup();
    try {
      const result = await gateway.attempt(dispatch, 'job-1', commit);
      expect(result).toEqual({ outcome: 'unresolved', reason: 'calls-finished', callsMade: 3 });
      expect(call.mock.calls.map((c) => c[0])).toEqual(['push-ref', 'open-pull-request', 'read-back']);
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ fence: 1, endReason: 'completed' });
    } finally { ledger.close(); }
  });

  it('should refuse a revoked fence before recording started or calling', async () => {
    const { dispatch, ledger, gateway, call } = setup();
    try {
      ledger.revokeAeepFence('gw-task', 1, 'n-1', 1);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should refuse a lower generation than one already seen', async () => {
    const { dispatch, ledger, gateway, call } = setup();
    try {
      ledger.observeAeepGrant('gw-task', 2);
      expect((await gateway.attempt(dispatch, 'job-1', commit)).reason).toBe('fence-refused');
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should end unresolved with no call when revoked between the check and the effect', async () => {
    const { dispatch, ledger, call } = setup();
    try {
      const wrapped: AeepGatewayLedger = {
        lookupAeepDispatch: (k) => ledger.lookupAeepDispatch(k), readAeepFence: (t, f) => ledger.readAeepFence(t, f),
        endAeepPrEffect: (...a) => ledger.endAeepPrEffect(...a), revokeAeepFence: (...a) => ledger.revokeAeepFence(...a),
        observeAeepGrant: (...a) => ledger.observeAeepGrant(...a),
        startAeepPrEffect: (...a) => { const r = ledger.startAeepPrEffect(...a); ledger.revokeAeepFence('gw-task', 1, 'late', 1); return r; },
      };
      const gateway = new AeepPrGateway(wrapped, { permitsCreation: async () => true },
        { readiness: () => ({ ready: true }), steps: ['push-ref'], call: (s, _d, _i, sig) => call(s, sig) }, new FakeClock());
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'revoked-before-call', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'revoked' });
    } finally { ledger.close(); }
  });

  it('should stop the remaining calls and end unresolved when revoked between calls', async () => {
    const { dispatch, ledger, gateway, call } = setup();
    try {
      call.mockImplementationOnce(async () => { ledger.revokeAeepFence('gw-task', 1, 'mid', 1); });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 1 });
      expect(call).toHaveBeenCalledTimes(1);
    } finally { ledger.close(); }
  });

  it('should make exactly one call set for concurrent duplicate attempts on one file-backed ledger', async () => {
    const file = dbFile();
    const a = setup({ file });
    const other = openLedger(file);
    try {
      const callB = vi.fn(async () => {});
      const gatewayB = new AeepPrGateway(other, { permitsCreation: async () => true },
        { readiness: () => ({ ready: true }), steps: ['push-ref'], call: callB }, new FakeClock());
      const results = await Promise.all([a.gateway.attempt(a.dispatch, 'job-1', commit), gatewayB.attempt(a.dispatch, 'job-1', commit)]);
      expect(results.map((r) => r.reason).sort()).toEqual(['calls-finished', 'duplicate']);
      expect(results.reduce((n, r) => n + r.callsMade, 0)).toBe(a.call.mock.calls.length + callB.mock.calls.length);
    } finally { a.ledger.close(); other.close(); }
  });

  it('should not call again after a restart on a file-backed ledger', async () => {
    const file = dbFile();
    const first = setup({ file });
    await first.gateway.attempt(first.dispatch, 'job-1', commit);
    first.ledger.close();
    const reopened = openLedger(file);
    try {
      const call = vi.fn(async () => {});
      const gateway = new AeepPrGateway(reopened, { permitsCreation: async () => true }, { readiness: () => ({ ready: true }), steps: ['push-ref'], call }, new FakeClock());
      expect(await gateway.attempt(first.dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'duplicate', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
    } finally { reopened.close(); }
  });

  it('should leave a lost acknowledgement unresolved and never resend', async () => {
    const { dispatch, ledger, gateway, call } = setup({ steps: ['open-pull-request'] });
    try {
      call.mockRejectedValueOnce(new Error('connection dropped after the pull request was committed'));
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 1 });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'duplicate', callsMade: 0 });
      expect(call).toHaveBeenCalledTimes(1);
    } finally { ledger.close(); }
  });

  it('should make no call and leave no marker when authority has expired', async () => {
    const { dispatch, ledger, gateway, call, permitsCreation } = setup();
    try {
      permitsCreation.mockResolvedValue(false);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'authority-refused', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should stop when authority expires between calls', async () => {
    const { dispatch, ledger, gateway, call, permitsCreation } = setup();
    try {
      permitsCreation.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'authority-refused', callsMade: 1 });
      expect(call).toHaveBeenCalledTimes(1);
    } finally { ledger.close(); }
  });
});

describe('in-flight window (Decision 3, Bounded window)', () => {
  it('should state the owner-chosen values', () => {
    expect(AEEP_IN_FLIGHT_LIMIT_MS).toBe(600_000);
    expect(AEEP_STRAY_PR_WINDOW_MS).toBe(1_500_000);
  });

  it('should cancel a request unanswered after 10 minutes and count it unresolved', async () => {
    const { dispatch, ledger, gateway, call, clock } = setup();
    try {
      let seen: AbortSignal | undefined;
      call.mockImplementationOnce((_s, signal) => { seen = signal; return new Promise<void>(() => {}); });
      const pending = gateway.attempt(dispatch, 'job-1', commit);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
      clock.advance(AEEP_IN_FLIGHT_LIMIT_MS - 1);
      expect(seen?.aborted).toBe(false);
      clock.advance(1);
      expect(await pending).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 1 });
      expect(seen?.aborted).toBe(true);
      expect(call).toHaveBeenCalledTimes(1);
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'deadline' });
    } finally { ledger.close(); }
  });

  it('should stop on caller cancellation and report it unresolved', async () => {
    const { dispatch, ledger, gateway, call } = setup();
    try {
      const controller = new AbortController();
      call.mockImplementationOnce(() => { queueMicrotask(() => controller.abort()); return new Promise<void>(() => {}); });
      expect(await gateway.attempt(dispatch, 'job-1', commit, controller.signal)).toEqual({ outcome: 'unresolved', reason: 'cancelled', callsMade: 1 });
    } finally { ledger.close(); }
  });
});

describe('failing closed (Decision 3, Failing closed)', () => {
  it('should be blocked, with no marker, when the effect port is not ready or throws', async () => {
    const { dispatch, ledger, permitsCreation } = setup();
    try {
      for (const readiness of [() => ({ ready: false as const, reason: 'gateway-not-built' as const }), () => { throw new Error('down'); }]) {
        const gateway = new AeepPrGateway(ledger, { permitsCreation }, { readiness, steps: ['push-ref'], call: async () => {} }, new FakeClock());
        expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'blocked', reason: 'gateway-not-built', callsMade: 0 });
      }
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should be blocked when the ledger is unavailable at start, with no call', async () => {
    const { dispatch, ledger, call } = setup();
    try {
      const broken: AeepGatewayLedger = { ...ledgerPick(ledger), startAeepPrEffect: () => { throw new Error('database is locked'); } };
      const gateway = new AeepPrGateway(broken, { permitsCreation: async () => true },
        { readiness: () => ({ ready: true }), steps: ['push-ref'], call: (s, _d, _i, sig) => call(s, sig) }, new FakeClock());
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'blocked', reason: 'ledger-unavailable', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should stop and end unresolved when the fence cannot be read between calls', async () => {
    const { dispatch, ledger, call } = setup();
    try {
      const broken: AeepGatewayLedger = { ...ledgerPick(ledger), readAeepFence: () => { throw new Error('disk error'); } };
      const gateway = new AeepPrGateway(broken, { permitsCreation: async () => true },
        { readiness: () => ({ ready: true }), steps: ['push-ref'], call: (s, _d, _i, sig) => call(s, sig) }, new FakeClock());
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should never report success for any input', async () => {
    const { ledger, gateway } = setup();
    try {
      for (const bad of [null, {}, 'x']) expect((await gateway.attempt(bad, 'job-1', commit)).outcome).toBe('denied');
      expect((await gateway.attempt(makeDispatch('gw-task', 1), 'foreign', commit)).outcome).toBe('denied');
    } finally { ledger.close(); }
  });
});

function ledgerPick(ledger: SqliteJobLedger): AeepGatewayLedger {
  return {
    lookupAeepDispatch: (k) => ledger.lookupAeepDispatch(k), readAeepFence: (t, f) => ledger.readAeepFence(t, f),
    startAeepPrEffect: (...a) => ledger.startAeepPrEffect(...a), endAeepPrEffect: (...a) => ledger.endAeepPrEffect(...a),
    revokeAeepFence: (...a) => ledger.revokeAeepFence(...a), observeAeepGrant: (...a) => ledger.observeAeepGrant(...a),
  };
}

describe('revocation core and acknowledgement', () => {
  const key = 'fake-test-key';
  const sign = (m: Omit<AeepRevocationMessage, 'signature'>) => sha(key + canonicalRevocationBytes(m));
  const authenticator = { verify: async (m: AeepRevocationMessage) => m.signature === sign(m) };
  const message = (over: Partial<Omit<AeepRevocationMessage, 'signature'>> = {}, clock?: FakeClock): AeepRevocationMessage => {
    const base = { taskId: 'gw-task', fence: 1, nonce: 'nonce-1', issuedAtMs: clock?.nowMs() ?? 1_000_000, ...over };
    return { ...base, signature: sign(base) };
  };

  it('should acknowledge "no effect started" when nothing started for the key', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      expect(await core.revoke(message({}, clock))).toEqual({ status: 'acknowledged', effect: 'no-effect-started', replayed: false });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('revoked');
    } finally { ledger.close(); }
  });

  it('should acknowledge "an effect may be in flight" when started was recorded for the key', async () => {
    const { dispatch, ledger, gateway, clock } = setup();
    try {
      await gateway.attempt(dispatch, 'job-1', commit);
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      expect(await core.revoke(message({}, clock))).toEqual({ status: 'acknowledged', effect: 'effect-may-be-in-flight', replayed: false });
    } finally { ledger.close(); }
  });

  it('should reject an unauthenticated or tampered message and change nothing', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      const good = message({}, clock);
      expect(await core.revoke({ ...good, signature: 'forged' })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(await core.revoke({ ...good, fence: 9 })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should treat a replayed message as a replay that changes nothing', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      const m = message({ fence: 2 }, clock);
      expect((await core.revoke(m)).status).toBe('acknowledged');
      expect(await core.revoke(m)).toMatchObject({ status: 'acknowledged', replayed: true });
      // A replay of an older nonce cannot lower the fence either.
      expect(ledger.readAeepFence('gw-task', 2)).toBe('revoked');
    } finally { ledger.close(); }
  });

  it('should reject a correctly signed message that is too old', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      expect(await core.revoke(message({ issuedAtMs: clock.nowMs() - 10 * 60_000 }, clock))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should report unavailable, not an acknowledgement, when the ledger is down', async () => {
    const { clock } = setup();
    const core = new AeepRevocationCore({ revokeAeepFence: () => { throw new Error('database is locked'); } }, authenticator, clock);
    expect(await core.revoke(message({}, clock))).toEqual({ status: 'unavailable' });
  });

  it('should reject malformed input', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      expect(await core.revoke({ ...message({}, clock), fence: 0 })).toEqual({ status: 'rejected', reason: 'invalid' });
    } finally { ledger.close(); }
  });
});
