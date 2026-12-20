import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AEEP_REVOCATION_MAX_SKEW_MS, AEEP_STRAY_PR_WINDOW_MS, AeepPrGateway, AeepRevocationCore, canonicalRevocationBytes,
  type AeepEffectPort, type AeepEffectStep, type AeepGatewayLedger, type AeepRevocationMessage, type GatewayClock,
} from './aeep-pr-gateway';
import { AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_UNRESOLVED_WINDOW_MS } from './aeep-pr-repair';
import { parseAeepDispatch } from './aeep-receipt';
import Database from 'better-sqlite3';
import { AEEP_MAX_FENCE, SqliteJobLedger } from '../ledger/job-ledger';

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
  get pendingTimers() { return this.timers.length; }
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t);
    this.timers = this.timers.filter((x) => x.at > this.t);
    due.forEach((x) => x.fire());
  }
}

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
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
        endAeepPrEffect: (...a) => ledger.endAeepPrEffect(...a),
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

describe('authority checks, revocation timing and throws after started', () => {
  const portWith = (call: AeepEffectPort['call'], steps: AeepEffectPort['steps'] = ['push-ref']): AeepEffectPort =>
    ({ readiness: () => ({ ready: true }), steps, call });

  it('should make no call when a revocation lands during the authority check', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      let checks = 0;
      const authority = { permitsCreation: async () => { checks += 1; if (checks === 2) ledger.revokeAeepFence('gw-task', 1, 'during', 1); return true; } };
      const gateway = new AeepPrGateway(ledger, authority, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'revoked-before-call', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'revoked' });
    } finally { ledger.close(); }
  });

  it('should read the fence after the authority check and before the call, with nothing in between', async () => {
    const { dispatch, ledger, clock } = setup();
    try {
      const order: string[] = [];
      const wrapped: AeepGatewayLedger = { ...ledgerPick(ledger), readAeepFence: (t, f) => { order.push('fence'); return ledger.readAeepFence(t, f); } };
      const authority = { permitsCreation: async () => { order.push('authority'); return true; } };
      const gateway = new AeepPrGateway(wrapped, authority, portWith(async () => { order.push('call'); }), clock);
      await gateway.attempt(dispatch, 'job-1', commit);
      expect(order).toEqual(['authority', 'authority', 'fence', 'call']);
    } finally { ledger.close(); }
  });

  it('should end unresolved and end the row when the port throws synchronously after started', async () => {
    const { dispatch, ledger, clock } = setup();
    try {
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith(() => { throw new Error('sync boom'); }), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 1 });
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'failed' });
      expect(clock.pendingTimers).toBe(0);
    } finally { ledger.close(); }
  });

  it('should end the row with the last good time when the clock returns NaN at the ending write', async () => {
    const { dispatch, ledger, clock } = setup();
    try {
      const end = vi.spyOn(ledger, 'endAeepPrEffect');
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true },
        portWith(async () => { clock.nowMs = () => NaN; throw new Error('call boom'); }), clock);
      const startedAt = clock.t;
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 1 });
      expect(end).toHaveBeenCalledTimes(1);
      expect(end.mock.calls[0]?.[1]).toBe(startedAt);
    } finally { ledger.close(); }
  });

  it('should fail closed, with no call, when the clock stops returning a number after started', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      let reads = 0;
      clock.nowMs = () => (++reads === 1 ? clock.t : NaN);
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'deadline' });
    } finally { ledger.close(); }
  });

  it('should end unresolved and end the row when reading the steps throws after started', async () => {
    const { dispatch, ledger, clock } = setup();
    try {
      const port: AeepEffectPort = { readiness: () => ({ ready: true }), call: async () => {},
        get steps(): readonly AeepEffectStep[] { throw new Error('steps boom'); } };
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, port, clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'failed' });
      expect(clock.pendingTimers).toBe(0);
    } finally { ledger.close(); }
  });

  it('should end unresolved at the deadline when the authority check never settles after started', async () => {
    const { dispatch, ledger, clock, call } = setup();
    try {
      let checks = 0;
      const authority = { permitsCreation: () => (++checks === 1 ? Promise.resolve(true) : new Promise<boolean>(() => {})) };
      const gateway = new AeepPrGateway(ledger, authority, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      const pending = gateway.attempt(dispatch, 'job-1', commit);
      await vi.waitFor(() => expect(checks).toBe(2));
      clock.advance(AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(await pending).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'deadline' });
    } finally { ledger.close(); }
  });

  it('should cancel the deadline timer on every end', async () => {
    const { dispatch, ledger, gateway, clock } = setup();
    try {
      await gateway.attempt(dispatch, 'job-1', commit);
      expect(clock.pendingTimers).toBe(0);
    } finally { ledger.close(); }
  });
});

describe('in-flight window (Decision 3, Bounded window)', () => {
  it('should state the owner-chosen values', () => {
    expect(AEEP_PR_UNRESOLVED_WINDOW_MS).toBe(600_000);
    expect(AEEP_PR_REPAIR_INTERVAL_MS).toBe(900_000);
    expect(AEEP_STRAY_PR_WINDOW_MS).toBe(1_500_000);
  });

  it('should cancel a request unanswered after 10 minutes and count it unresolved', async () => {
    const { dispatch, ledger, gateway, call, clock } = setup();
    try {
      let seen: AbortSignal | undefined;
      call.mockImplementationOnce((_s, signal) => { seen = signal; return new Promise<void>(() => {}); });
      const pending = gateway.attempt(dispatch, 'job-1', commit);
      await vi.waitFor(() => expect(call).toHaveBeenCalledTimes(1));
      clock.advance(AEEP_PR_UNRESOLVED_WINDOW_MS - 1);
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

describe('ledger revocation and start rules', () => {
  const intentFor = (dispatch: ReturnType<typeof makeDispatch>) => ({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1',
    repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit });

  it('should revoke two tasks that reuse one nonce', () => {
    const { ledger } = setup();
    try {
      expect(ledger.revokeAeepFence('gw-task', 1, 'same', 1)).toEqual({ kind: 'revoked', effect: 'no-effect-started' });
      expect(ledger.revokeAeepFence('other-task', 1, 'same', 2)).toEqual({ kind: 'replayed', effect: 'no-effect-started' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('revoked');
      expect(ledger.readAeepFence('other-task', 1)).toBe('revoked');
    } finally { ledger.close(); }
  });

  it('should not lower the highest generation seen when a lower one is revoked', () => {
    const { ledger } = setup();
    try {
      ledger.observeAeepGrant('gw-task', 5);
      ledger.revokeAeepFence('gw-task', 3, 'n-1', 1);
      expect(ledger.readAeepFence('gw-task', 3)).toBe('revoked');
      expect(ledger.readAeepFence('gw-task', 4)).toBe('stale');
      expect(ledger.readAeepFence('gw-task', 5)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should answer "may be in flight" when only the one-shot attempt marker exists for the key', () => {
    const { dispatch, ledger } = setup();
    try {
      expect(ledger.reserveAeepPrAttempt(intentFor(dispatch))).toBe('reserved');
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(ledger.revokeAeepFence('gw-task', 1, 'n-1', 1).effect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse to start for another task, another generation or an unknown key', () => {
    const { dispatch, ledger } = setup();
    try {
      const intent = intentFor(dispatch);
      expect(ledger.startAeepPrEffect(intent, 'other-task', 1, 1)).toBe('missing');
      expect(ledger.startAeepPrEffect(intent, 'gw-task', 2, 1)).toBe('missing');
      expect(ledger.startAeepPrEffect({ ...intent, dispatchKey: sha('unknown') }, 'gw-task', 1, 1)).toBe('missing');
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(ledger.startAeepPrEffect(intent, 'gw-task', 1, 1)).toBe('started');
    } finally { ledger.close(); }
  });

  it('should hold the write lock for the whole start and revoke transactions', () => {
    const file = dbFile();
    const { dispatch, ledger } = setup({ file });
    const other = new Database(file, { timeout: 0 });
    try {
      const probe = (): string => { try { other.exec('BEGIN IMMEDIATE'); other.exec('ROLLBACK'); return 'free'; } catch { return 'locked'; } };
      const seen: string[] = [];
      const reserve = ledger.reserveAeepPrAttempt.bind(ledger);
      vi.spyOn(ledger, 'reserveAeepPrAttempt').mockImplementation((input) => { seen.push(probe()); return reserve(input); });
      expect(ledger.startAeepPrEffect(intentFor(dispatch), 'gw-task', 1, 1)).toBe('started');
      expect(seen).toEqual(['locked']);
      // A replayed nonce writes nothing before the fence raise, so only an immediate transaction holds the lock here.
      ledger.revokeAeepFence('gw-task', 1, 'n-1', 1);
      const realPrepare = Database.prototype.prepare;
      vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: InstanceType<typeof Database>, source: string) {
        if (source.startsWith('INSERT INTO aeep_fence')) seen.push(probe());
        return realPrepare.call(this, source);
      });
      expect(ledger.revokeAeepFence('gw-task', 2, 'n-1', 2).kind).toBe('replayed');
      expect(seen).toEqual(['locked', 'locked']);
    } finally { other.close(); ledger.close(); }
  });

  it('should reject a generation above the maximum and an untrimmed task identity', () => {
    const { ledger } = setup();
    try {
      expect(() => ledger.revokeAeepFence('gw-task', AEEP_MAX_FENCE + 1, 'n-1', 1)).toThrow('Invalid fence');
      expect(() => ledger.revokeAeepFence(' gw-task ', 1, 'n-2', 1)).toThrow('Invalid task identity');
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
      expect(ledger.revokeAeepFence('gw-task', AEEP_MAX_FENCE, 'n-3', 1).kind).toBe('revoked');
    } finally { ledger.close(); }
  });
});

function ledgerPick(ledger: SqliteJobLedger): AeepGatewayLedger {
  return {
    lookupAeepDispatch: (k) => ledger.lookupAeepDispatch(k), readAeepFence: (t, f) => ledger.readAeepFence(t, f),
    startAeepPrEffect: (...a) => ledger.startAeepPrEffect(...a), endAeepPrEffect: (...a) => ledger.endAeepPrEffect(...a),
  };
}

describe('positive start check, deadline by the clock and guard coverage', () => {
  const portWith = (call: AeepEffectPort['call'], steps: AeepEffectPort['steps'] = ['push-ref', 'open-pull-request', 'read-back']): AeepEffectPort =>
    ({ readiness: () => ({ ready: true }), steps, call });

  it('should block with no call when the start result is not exactly "started"', async () => {
    for (const odd of [undefined, null, 'started-ish', 'STARTED', true]) {
      const { dispatch, ledger, call, clock } = setup();
      try {
        const odder: AeepGatewayLedger = { ...ledgerPick(ledger), startAeepPrEffect: () => odd as never };
        const gateway = new AeepPrGateway(odder, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
        expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'blocked', reason: 'ledger-unavailable', callsMade: 0 });
        expect(call).not.toHaveBeenCalled();
        expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      } finally { ledger.close(); }
    }
  });

  it('should stop when the clock passes the limit during a stalled call, though no timer has fired', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      // The fake clock moves forward without delivering its timers, as a held-up event loop would.
      call.mockImplementationOnce(async () => { clock.t += AEEP_PR_UNRESOLVED_WINDOW_MS + 1; });
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 1 });
      expect(call).toHaveBeenCalledTimes(1);
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'deadline' });
    } finally { ledger.close(); }
  });

  it('should stop when the clock passes the limit during the authority check, before the fence read', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const reads: string[] = [];
      const wrapped: AeepGatewayLedger = { ...ledgerPick(ledger), readAeepFence: (t, f) => { reads.push('fence'); return ledger.readAeepFence(t, f); } };
      let checks = 0;
      const authority = { permitsCreation: async () => { if (++checks === 2) clock.t += AEEP_PR_UNRESOLVED_WINDOW_MS; return true; } };
      const gateway = new AeepPrGateway(wrapped, authority, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(reads).toEqual([]);
    } finally { ledger.close(); }
  });

  it('should still allow a call one millisecond before the limit', async () => {
    const { dispatch, ledger, call, clock } = setup({ steps: ['push-ref'] });
    try {
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => { clock.t += AEEP_PR_UNRESOLVED_WINDOW_MS - 1; return true; } },
        portWith((s, _d, _i, sig) => call(s, sig), ['push-ref']), clock);
      expect((await gateway.attempt(dispatch, 'job-1', commit)).callsMade).toBe(1);
    } finally { ledger.close(); }
  });

  it('should stop the calls when an authority check rejects or throws between calls', async () => {
    for (const fail of [() => Promise.reject(new Error('lookup down')), () => { throw new Error('sync boom'); }]) {
      const { dispatch, ledger, call, clock } = setup();
      try {
        let checks = 0;
        const authority = { permitsCreation: (() => (++checks <= 2 ? Promise.resolve(true) : fail())) as () => Promise<boolean> };
        const gateway = new AeepPrGateway(ledger, authority, portWith((s, _d, _i, sig) => call(s, sig)), clock);
        expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'authority-refused', callsMade: 1 });
        expect(call).toHaveBeenCalledTimes(1);
        expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'authority-lost' });
      } finally { ledger.close(); }
    }
  });

  it('should stop on any authority answer that is not exactly true', async () => {
    for (const answer of [undefined, null, 'true', 1, {}, false]) {
      const { dispatch, ledger, call, clock } = setup();
      try {
        let checks = 0;
        const authority = { permitsCreation: (async () => (++checks <= 2 ? true : answer)) as () => Promise<boolean> };
        const gateway = new AeepPrGateway(ledger, authority, portWith((s, _d, _i, sig) => call(s, sig)), clock);
        expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'authority-refused', callsMade: 1 });
      } finally { ledger.close(); }
      const before = setup();
      try {
        const gateway = new AeepPrGateway(before.ledger, { permitsCreation: (async () => answer) as () => Promise<boolean> }, before.effect, before.clock);
        expect(await gateway.attempt(before.dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'authority-refused', callsMade: 0 });
        expect(before.ledger.readAeepEffect(before.dispatch.key)).toBeUndefined();
      } finally { before.ledger.close(); }
    }
  });

  it('should block with ledger-unavailable, and no marker, when the authority check throws before started', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => { throw new Error('lookup down'); } }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'blocked', reason: 'ledger-unavailable', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should wait, recording nothing, when the authority check never settles before started', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const gateway = new AeepPrGateway(ledger, { permitsCreation: () => new Promise<boolean>(() => {}) }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      let settled = false;
      void gateway.attempt(dispatch, 'job-1', commit).then(() => { settled = true; });
      clock.advance(AEEP_STRAY_PR_WINDOW_MS);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should keep the marker, and still report unresolved, when the ending write itself fails', async () => {
    const { dispatch, ledger, clock } = setup();
    try {
      const wrapped: AeepGatewayLedger = { ...ledgerPick(ledger), endAeepPrEffect: () => { throw new Error('disk full'); } };
      const gateway = new AeepPrGateway(wrapped, { permitsCreation: async () => true }, portWith(async () => {}), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'calls-finished', callsMade: 3 });
      const row = ledger.readAeepEffect(dispatch.key);
      expect(row).toBeDefined();
      expect(row?.endReason).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should report a stale generation after started with the revoked reasons and stop the calls', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      call.mockImplementationOnce(async () => { ledger.observeAeepGrant('gw-task', 2); });
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 1 });
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'revoked' });
    } finally { ledger.close(); }
  });

  it('should end unresolved and end the row when the clock throws while the timer is set', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const throwing: GatewayClock = { nowMs: () => clock.nowMs(), after: () => { throw new Error('timer unavailable'); } };
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), throwing);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'failed' });
    } finally { ledger.close(); }
  });

  it('should make no call when the fence read itself stalls past the limit', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const wrapped: AeepGatewayLedger = { ...ledgerPick(ledger), readAeepFence: (t, f) => {
        const status = ledger.readAeepFence(t, f);
        clock.t += AEEP_PR_UNRESOLVED_WINDOW_MS;
        return status;
      } };
      const gateway = new AeepPrGateway(wrapped, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'deadline', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'deadline' });
    } finally { ledger.close(); }
  });

  it('should end the row with the last good time when the clock throws after started', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      let reads = 0;
      const broken: GatewayClock = { nowMs: () => { if (++reads > 1) throw new Error('clock gone'); return clock.nowMs(); }, after: (ms, fire) => clock.after(ms, fire) };
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), broken);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'call-failed', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ startedAtMs: 1_000_000, endedAtMs: 1_000_000, endReason: 'failed' });
    } finally { ledger.close(); }
  });

  it('should not reject when the clock returns something that is not a cancel function', async () => {
    for (const odd of [undefined, 'cancel', 7, {}]) {
      const { dispatch, ledger, call, clock } = setup();
      try {
        const broken: GatewayClock = { nowMs: () => clock.nowMs(), after: (() => odd) as unknown as GatewayClock['after'] };
        const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), broken);
        expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'calls-finished', callsMade: 3 });
        expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ endReason: 'completed' });
      } finally { ledger.close(); }
    }
  });

  it('should block, with no row and no call, when the clock throws before started', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const broken: GatewayClock = { nowMs: () => { throw new Error('clock gone'); }, after: (ms, fire) => clock.after(ms, fire) };
      const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), broken);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'blocked', reason: 'ledger-unavailable', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should deny with not-reserved when the start answers missing after the lookup passed', async () => {
    const { dispatch, ledger, call, clock } = setup();
    try {
      const wrapped: AeepGatewayLedger = { ...ledgerPick(ledger), startAeepPrEffect: () => 'missing' };
      const gateway = new AeepPrGateway(wrapped, { permitsCreation: async () => true }, portWith((s, _d, _i, sig) => call(s, sig)), clock);
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'not-reserved', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should put no microtask between the fence read and the call', async () => {
    const { dispatch, ledger, clock } = setup();
    try {
      // A revocation is queued as a microtask straight after the fence read. If the call were moved into a promise
      // chain, the revocation would run first and the call would see a revoked fence.
      const wrapped: AeepGatewayLedger = { ...ledgerPick(ledger), readAeepFence: (t, f) => {
        const status = ledger.readAeepFence(t, f);
        if (status === 'ok' && ledger.readAeepEffect(dispatch.key)?.endedAtMs === undefined) queueMicrotask(() => { ledger.revokeAeepFence('gw-task', 1, 'micro', 1); });
        return status;
      } };
      const fenceAtCall: string[] = [];
      const gateway = new AeepPrGateway(wrapped, { permitsCreation: async () => true },
        portWith(async () => { fenceAtCall.push(ledger.readAeepFence('gw-task', 1)); }), clock);
      const result = await gateway.attempt(dispatch, 'job-1', commit);
      // The first call began before the revocation ran. The revocation then stopped the second.
      expect(fenceAtCall).toEqual(['ok']);
      expect(result).toEqual({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 1 });
      expect(ledger.revokeAeepFence('gw-task', 1, 'after', 2).effect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should raise the highest generation seen when it starts, so a lower one is then stale', () => {
    const { dispatch, ledger } = setup({ fence: 3 });
    try {
      expect(ledger.readAeepFence('gw-task', 2)).toBe('ok');
      expect(ledger.startAeepPrEffect({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1',
        repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit }, 'gw-task', 3, 1)).toBe('started');
      expect(ledger.readAeepFence('gw-task', 2)).toBe('stale');
      expect(ledger.readAeepFence('gw-task', 3)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should not overwrite an effect row that has already ended', () => {
    const { dispatch, ledger } = setup();
    try {
      ledger.startAeepPrEffect({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1',
        repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit }, 'gw-task', 1, 10);
      ledger.endAeepPrEffect(dispatch.key, 20, 'completed');
      ledger.endAeepPrEffect(dispatch.key, 30, 'failed');
      expect(ledger.readAeepEffect(dispatch.key)).toEqual({ fence: 1, startedAtMs: 10, endedAtMs: 20, endReason: 'completed' });
    } finally { ledger.close(); }
  });

  it('should answer for an effect started at or below the revoked generation, and not for a higher one', () => {
    const { dispatch, ledger } = setup({ fence: 3 });
    try {
      ledger.startAeepPrEffect({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1',
        repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit }, 'gw-task', 3, 1);
      expect(ledger.revokeAeepFence('gw-task', 2, 'n-low', 2).effect).toBe('no-effect-started');
      expect(ledger.revokeAeepFence('gw-task', 4, 'n-high', 3).effect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse to write a marker for a generation that a revocation already covers, or for a stale one', () => {
    const { dispatch, ledger } = setup({ fence: 3 });
    try {
      const intent = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit };
      expect(ledger.revokeAeepFence('gw-task', 3, 'n-1', 1).effect).toBe('no-effect-started');
      expect(ledger.reserveAeepPrAttempt(intent)).toBe('fenced');
      expect(ledger.revokeAeepFence('gw-task', 5, 'n-2', 2).effect).toBe('no-effect-started');
    } finally { ledger.close(); }
    const stale = setup({ fence: 3 });
    try {
      stale.ledger.observeAeepGrant('gw-task', 4);
      expect(stale.ledger.reserveAeepPrAttempt({ dispatchKey: stale.dispatch.key, payloadSha256: stale.dispatch.payloadSha256, jobId: 'job-1',
        repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit })).toBe('fenced');
    } finally { stale.ledger.close(); }
  });

  it('should answer for a one-shot marker at a lower generation too', () => {
    const { dispatch, ledger } = setup({ fence: 3 });
    try {
      expect(ledger.reserveAeepPrAttempt({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1',
        repository: 'example/widgets', baseSha: 'a'.repeat(40), headSha: commit })).toBe('reserved');
      expect(ledger.revokeAeepFence('gw-task', 5, 'n-high', 1).effect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse a dispatch whose task id has outer spaces or whose generation is above the maximum', () => {
    const order = (taskId: string) => ({ schemaVersion: 1, taskId, repository: 'example/widgets', baseSha: 'a'.repeat(40), workflow: 'ticket-to-pr',
      item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } });
    for (const [taskId, fence] of [[' gw-task ', 1], ['gw-task', AEEP_MAX_FENCE + 1]] as const) {
      const o = order(taskId);
      const input = { key: sha(JSON.stringify(['aeep-dispatch-v1', taskId, fence])), payloadSha256: sha(JSON.stringify(o)), order: o, lease: { taskId, workerId: 'worker-1', fence } };
      expect(() => parseAeepDispatch(input)).toThrow('Invalid execution lease');
      const { ledger } = setup();
      try {
        expect(() => ledger.reserveAeepDispatch({ taskId, fence, key: input.key, payloadSha256: input.payloadSha256 })).toThrow('Invalid dispatch identity');
      } finally { ledger.close(); }
    }
    const o = order('gw-task');
    expect(parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', 'gw-task', AEEP_MAX_FENCE])), payloadSha256: sha(JSON.stringify(o)), order: o,
      lease: { taskId: 'gw-task', workerId: 'worker-1', fence: AEEP_MAX_FENCE } }).lease.fence).toBe(AEEP_MAX_FENCE);
  });

  it('should accept a revocation exactly 5 minutes old or ahead, and refuse one millisecond more', async () => {
    const { ledger, clock } = setup();
    try {
      const key = 'fake-test-key';
      const sign = (m: Omit<AeepRevocationMessage, 'signature'>) => sha(key + canonicalRevocationBytes(m));
      const core = new AeepRevocationCore(ledger, { verify: async (m) => m.signature === sign(m) }, clock);
      const at = (issuedAtMs: number, nonce: string): AeepRevocationMessage => { const base = { taskId: 'gw-task', fence: 1, nonce, issuedAtMs }; return { ...base, signature: sign(base) }; };
      expect((await core.revoke(at(clock.nowMs() - AEEP_REVOCATION_MAX_SKEW_MS, 'a'))).status).toBe('acknowledged');
      expect((await core.revoke(at(clock.nowMs() + AEEP_REVOCATION_MAX_SKEW_MS, 'b'))).status).toBe('acknowledged');
      expect(await core.revoke(at(clock.nowMs() - AEEP_REVOCATION_MAX_SKEW_MS - 1, 'c'))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(await core.revoke(at(clock.nowMs() + AEEP_REVOCATION_MAX_SKEW_MS + 1, 'd'))).toEqual({ status: 'rejected', reason: 'stale-message' });
    } finally { ledger.close(); }
  });
});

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

  it('should reject a correctly signed message dated far in the future', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      expect(await core.revoke(message({ issuedAtMs: clock.nowMs() + 10 * 60_000 }, clock))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(AEEP_REVOCATION_MAX_SKEW_MS).toBe(300_000);
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should apply a revocation whose nonce was first used for another task', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      await core.revoke(message({ taskId: 'task-a', nonce: 'same' }, clock));
      expect(await core.revoke(message({ taskId: 'task-b', nonce: 'same' }, clock))).toEqual({ status: 'acknowledged', effect: 'no-effect-started', replayed: true });
      expect(ledger.readAeepFence('task-b', 1)).toBe('revoked');
    } finally { ledger.close(); }
  });

  it('should reject a generation above the maximum and an untrimmed task id', async () => {
    const { ledger, clock } = setup();
    try {
      const core = new AeepRevocationCore(ledger, authenticator, clock);
      expect(await core.revoke(message({ fence: AEEP_MAX_FENCE + 1 }, clock))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await core.revoke(message({ taskId: ' gw-task ' }, clock))).toEqual({ status: 'rejected', reason: 'invalid' });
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
