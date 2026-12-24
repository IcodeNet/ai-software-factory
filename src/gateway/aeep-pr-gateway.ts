import { parseAeepDispatch, type Dispatch } from './aeep-receipt';
import type { AeepPrEffectAuthority, AeepPrEffectBlockReason } from './aeep-pr-creation';
import { AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_UNRESOLVED_WINDOW_MS } from './aeep-pr-repair';
import { AEEP_MAX_FENCE, type AeepPrIntent, type AeepRevocationEffectState, type SqliteJobLedger } from '../ledger/job-ledger';

/**
 * Offline core of the single-writer gateway (ADR 0139 Decision 3). It holds decision logic and ledger state only.
 * It makes no code-host call, holds no credential, mints no token and uses no network: the effect sits behind
 * {@link AeepEffectPort}, and nothing in production mounts this class unless `AEEP_PR_GATEWAY_ENABLED` is on (see
 * `aeep-pr-entry.ts`). With the switch off, `blockedAeepPrEffectReceiver` stays the receiver.
 */

/** The longest a stray draft pull request can exist: the in-flight limit plus one run of the detect-and-repair job
 * (25 min). Both values are defined once, in `aeep-pr-repair.ts` (ADR 0139 Decision 3, "Bounded window"): the gateway
 * stops a request after `AEEP_PR_UNRESOLVED_WINDOW_MS` (10 minutes) and the job runs every `AEEP_PR_REPAIR_INTERVAL_MS`
 * (15 minutes). The job's decision core exists; its wiring is not built yet. */
export const AEEP_STRAY_PR_WINDOW_MS = AEEP_PR_UNRESOLVED_WINDOW_MS + AEEP_PR_REPAIR_INTERVAL_MS;

/** How far a revocation message's timestamp may differ from the gateway clock, in either direction (5 minutes). This
 * is a design default in this code, not an owner decision. A message outside it is refused even with a valid
 * signature and a fresh nonce, so a genuine revocation delayed past it stops nothing and must be sent again. */
export const AEEP_REVOCATION_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * How long a spent revocation nonce is kept after it was first seen: twice the message-age limit (10 minutes). A message
 * is accepted when its issue time is within the limit of the gateway clock, so it may first be accepted up to one limit
 * before its issue time and replayed up to one limit after it. Keeping the nonce for less than two limits could forget
 * it while a replay is still inside the window. A design default, not an owner decision.
 */
export const AEEP_REVOCATION_NONCE_RETENTION_MS = 2 * AEEP_REVOCATION_MAX_SKEW_MS;

/** Injectable time, so tests need no real waiting. `after` returns a function that cancels the timer. */
export interface GatewayClock {
  nowMs(): number;
  after(ms: number, fire: () => void): () => void;
}

export const systemGatewayClock: GatewayClock = Object.freeze({
  nowMs: (): number => Date.now(),
  after: (ms: number, fire: () => void): (() => void) => {
    const timer = setTimeout(fire, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
});

/** One call of the multi-call effect, in order (ADR 0139 Decision 3, "Several calls"). */
export type AeepEffectStep = 'read-base' | 'push-ref' | 'open-pull-request' | 'read-back';

/** The effect port. The code-host implementation is `src/adapters/vcs/github-aeep-pr-effect.ts`, built only when the switch is on. Tests use a fake. `call` must honour the
 * signal, but the gateway also stops waiting at the deadline if it does not. */
export interface AeepEffectPort {
  readiness(): { ready: true } | { ready: false; reason: AeepPrEffectBlockReason };
  readonly steps: readonly AeepEffectStep[];
  call(step: AeepEffectStep, dispatch: Dispatch, intent: AeepPrIntent, signal: AbortSignal): Promise<void>;
}

/** The ledger methods the gateway uses, so a test can wrap them to inject a revocation or an outage. */
export type AeepGatewayLedger = Pick<SqliteJobLedger,
  'lookupAeepDispatch' | 'readAeepFence' | 'startAeepPrEffect' | 'endAeepPrEffect'>;

/** What the gateway reports. There is no success value: even a clean run is unresolved until the read-only
 * observer binds the pull request (ADR 0139 Decision 3, last bullet). */
export type AeepGatewayOutcome = 'blocked' | 'denied' | 'conflict' | 'already-bound' | 'unresolved';

export type AeepGatewayReason =
  | 'gateway-not-built' | 'invalid-input' | 'not-reserved' | 'authority-refused' | 'fence-refused'
  | 'ledger-unavailable' | 'duplicate' | 'revoked-before-call' | 'revoked-between-calls' | 'deadline'
  | 'call-failed' | 'calls-finished' | 'cancelled';

export interface AeepGatewayResult {
  outcome: AeepGatewayOutcome;
  reason: AeepGatewayReason;
  /** How many effect calls were made. Zero means the effect never left the gateway. */
  callsMade: number;
}

export class AeepPrGateway {
  constructor(
    private readonly ledger: AeepGatewayLedger,
    private readonly authority: AeepPrEffectAuthority,
    private readonly effect: AeepEffectPort,
    private readonly clock: GatewayClock = systemGatewayClock,
    private readonly limitMs: number = AEEP_PR_UNRESOLVED_WINDOW_MS,
  ) {}

  /** Order of operations (ADR 0139 Decision 3): fence check and "started" in one ledger transaction, then the
   * effect port, with authority checked and then the fence read, with no await between, before every call. Every path fails closed. */
  async attempt(input: unknown, jobId: string, headSha: string, signal?: AbortSignal): Promise<AeepGatewayResult> {
    const result = (outcome: AeepGatewayOutcome, reason: AeepGatewayReason, callsMade = 0): AeepGatewayResult => ({ outcome, reason, callsMade });
    // Failing closed: a port that throws, or reports anything but ready, is blocked, not a success.
    let ready = false;
    try { ready = this.effect.readiness().ready === true; } catch { ready = false; }
    if (!ready) return result('blocked', 'gateway-not-built');

    let dispatch: Dispatch;
    let intent: AeepPrIntent;
    try {
      dispatch = parseAeepDispatch(input);
      if (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 256 ||
          !/^[a-f0-9]{40}$/.test(headSha) || headSha === dispatch.order.baseSha) return result('denied', 'invalid-input');
      intent = Object.freeze({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId,
        repository: dispatch.order.repository, baseSha: dispatch.order.baseSha, headSha });
    } catch { return result('denied', 'invalid-input'); }

    const { taskId, fence } = dispatch.lease;
    if (signal?.aborted) return result('denied', 'cancelled');

    // Authority is checked before anything is recorded, so an expired lease leaves no marker behind.
    try {
      const receipt = this.ledger.lookupAeepDispatch(dispatch.key);
      if (!(receipt?.state === 'quarantined' && receipt.jobId === jobId && receipt.payloadSha256 === dispatch.payloadSha256))
        return result('denied', 'not-reserved');
      if (await this.authority.permitsCreation(dispatch, intent, signal) !== true) return result('denied', 'authority-refused');
    } catch { return result('blocked', 'ledger-unavailable'); }
    if (signal?.aborted) return result('denied', 'cancelled');

    // Check the fence, then record "started" (Decision 3, "Started, then mint"). No call has been made yet, so a
    // ledger outage here is `blocked`: nothing happened.
    let startedAt: number;
    let started: ReturnType<AeepGatewayLedger['startAeepPrEffect']>;
    try {
      startedAt = this.clock.nowMs();
      started = this.ledger.startAeepPrEffect(intent, taskId, fence, startedAt);
    } catch { return result('blocked', 'ledger-unavailable'); }
    if (started === 'fenced') return result('denied', 'fence-refused');
    if (started === 'conflict' || started === 'already-bound') return result(started, 'duplicate');
    if (started === 'uncertain') return result('unresolved', 'duplicate');
    if (started === 'missing') return result('denied', 'not-reserved');
    // Positive check: only an exact `started` permits a call. Any other value, including one added later or a
    // broken ledger's `undefined`, is blocked with no call.
    if ((started as unknown) !== 'started') return result('blocked', 'ledger-unavailable');

    return this.runCalls(dispatch, intent, startedAt, signal);
  }

  private async runCalls(dispatch: Dispatch, intent: AeepPrIntent, startedAt: number, signal?: AbortSignal): Promise<AeepGatewayResult> {
    const { taskId, fence } = dispatch.lease;
    let callsMade = 0;
    // The ending write reads the clock on its own, so a clock that breaks after "started" still ends the row, with the last good time.
    let lastGoodMs = startedAt;
    const finish = (reason: AeepGatewayReason, end: Parameters<AeepGatewayLedger['endAeepPrEffect']>[2]): AeepGatewayResult => {
      try { const now = this.clock.nowMs(); if (Number.isFinite(now)) lastGoodMs = now; } catch { /* keep the last good time */ }
      // Best effort: an outage here must not turn into success, and the started marker already stands.
      try { this.ledger.endAeepPrEffect(intent.dispatchKey, lastGoodMs, end); } catch { /* the marker stays */ }
      return { outcome: 'unresolved', reason, callsMade };
    };
    // One deadline for the whole effect, counted from "started" (Decision 3, "Bounded window").
    const deadline = new AbortController();
    const onCancel = () => deadline.abort();
    let cancelTimer: () => void = () => {};
    const aborted = () => finish(signal?.aborted ? 'cancelled' : 'deadline', 'deadline');
    // The limit is also compared with the clock, synchronously: the timer callback runs only when the event loop
    // gets to it, so a stalled loop could otherwise let a call start after the limit.
    // Written so that a clock reading that is not a number counts as expired: a comparison with NaN is false, so the check asks "still inside the limit?" and negates it.
    const expired = () => deadline.signal.aborted || !(this.clock.nowMs() < startedAt + this.limitMs);
    try {
      signal?.addEventListener('abort', onCancel, { once: true });
      const cancel: unknown = this.clock.after(Math.max(0, startedAt + this.limitMs - this.clock.nowMs()), () => deadline.abort());
      // A clock that returns no cancel function must not make the attempt reject; the clock comparison still enforces the limit.
      if (typeof cancel === 'function') cancelTimer = cancel as () => void;
      for (const step of this.effect.steps) {
        if (expired()) return aborted();
        // Authority first, raced against the same deadline so a check that never settles cannot hang the attempt.
        const authority = await this.race(Promise.resolve().then(() => this.authority.permitsCreation(dispatch, intent, deadline.signal)), deadline.signal);
        if (authority.kind === 'aborted') return aborted();
        if (authority.kind === 'failed' || authority.value !== true) return finish('authority-refused', 'authority-lost');
        // From here to the call there is no await: the clock is compared, then the fence is read as the last step, so
        // a revocation cannot slip in between the read and the call (Decision 3, "Several calls"). The first call is included.
        if (expired()) return aborted();
        let status: ReturnType<SqliteJobLedger['readAeepFence']>;
        try { status = this.ledger.readAeepFence(taskId, fence); } catch { return finish('call-failed', 'failed'); }
        if (status !== 'ok') return finish(callsMade === 0 ? 'revoked-before-call' : 'revoked-between-calls', 'revoked');
        // A stall inside the fence read must not let a call start after the limit; this check is synchronous, so nothing runs before the call.
        if (expired()) return aborted();
        callsMade += 1;
        // Called directly, not through a promise chain, so nothing runs between the fence read and the call.
        let sent: Promise<void>;
        try { sent = this.effect.call(step, dispatch, intent, deadline.signal); } catch { return finish('call-failed', 'failed'); }
        const outcome = await this.race(sent, deadline.signal);
        if (outcome.kind === 'aborted') return aborted();
        if (outcome.kind === 'failed') return finish('call-failed', 'failed');
      }
      // A clean run is still not proof of provider state. Never retry; reconcile by independent read.
      return finish('calls-finished', 'completed');
    } catch {
      // "Started" is recorded and a call may have been made, so a throw is unresolved, never an exception. This
      // includes a clock that throws when the timer is set.
      return finish('call-failed', 'failed');
    } finally {
      try { cancelTimer(); } catch { /* a broken cancel function must not escape */ }
      signal?.removeEventListener('abort', onCancel);
    }
  }

  /** Stops waiting at the deadline even when the port ignores the signal; a late result is discarded. */
  private race<T>(pending: Promise<T>, signal: AbortSignal): Promise<{ kind: 'done'; value: T } | { kind: 'failed' } | { kind: 'aborted' }> {
    return new Promise((resolve) => {
      const onAbort = () => resolve({ kind: 'aborted' });
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
      pending.then((value) => resolve({ kind: 'done', value }), () => resolve({ kind: 'failed' })).finally(() => signal.removeEventListener('abort', onAbort));
    });
  }
}

/** A revocation message from AEEP. The signature covers every other field (see {@link canonicalRevocationBytes}). */
export interface AeepRevocationMessage {
  taskId: string;
  fence: number;
  nonce: string;
  issuedAtMs: number;
  signature: string;
}

/** The exact text a signer and the check must both use, so no field can change without breaking the signature. */
export function canonicalRevocationBytes(message: Omit<AeepRevocationMessage, 'signature'>): string {
  return JSON.stringify(['aeep-revocation-v1', message.taskId, message.fence, message.nonce, message.issuedAtMs]);
}

/** The message's own signature check, behind an interface. The real one is `Ed25519RevocationAuthenticator`
 * (`src/gateway/aeep-revocation-check.ts`); the route's sender check runs before it. It is
 * given the request's abort signal: a check that waits on anything (a key service, a network call) must stop when the
 * signal aborts, because the answer has then already gone out as `unavailable`. */
export interface AeepRevocationAuthenticator {
  verify(message: AeepRevocationMessage, signal?: AbortSignal): Promise<boolean>;
}

export type AeepRevocationResponse =
  | { status: 'acknowledged'; effect: AeepRevocationEffectState; replayed: boolean }
  | { status: 'rejected'; reason: 'unauthenticated' | 'invalid' | 'stale-message' }
  | { status: 'unavailable' };

/** Authenticated, replay-protected revocation (ADR 0139 Decision 3, "Fence" and "Acknowledgement content").
 * `unavailable` is not an acknowledgement: AEEP must not proceed or reassign on it (Decision 3, "Failing closed"). */
export class AeepRevocationCore {
  constructor(
    private readonly ledger: Pick<SqliteJobLedger, 'revokeAeepFence'>,
    private readonly authenticator: AeepRevocationAuthenticator,
    private readonly clock: GatewayClock = systemGatewayClock,
  ) {}

  /** `signal` is the inbound request's: once it aborts, the caller has been answered `unavailable`, so the check is not
   * started and nothing is written. AEEP sends the revocation again, as it does for any `unavailable`. */
  async revoke(message: AeepRevocationMessage, signal?: AbortSignal): Promise<AeepRevocationResponse> {
    const shaped = typeof message?.taskId === 'string' && message.taskId.trim() !== '' && message.taskId.length <= 128 &&
      message.taskId === message.taskId.trim() && Number.isSafeInteger(message.fence) && message.fence >= 1 &&
      message.fence <= AEEP_MAX_FENCE && typeof message.nonce === 'string' &&
      message.nonce.trim() !== '' && message.nonce.length <= 256 && Number.isSafeInteger(message.issuedAtMs) &&
      typeof message.signature === 'string';
    if (!shaped) return { status: 'rejected', reason: 'invalid' };
    if (signal?.aborted) return { status: 'unavailable' };
    let authentic = false;
    try { authentic = await this.authenticator.verify(message, signal) === true; } catch { authentic = false; }
    if (signal?.aborted) return { status: 'unavailable' };
    if (!authentic) return { status: 'rejected', reason: 'unauthenticated' };
    // A clock that throws is an outage: `unavailable`, which is not an acknowledgement.
    let now: number;
    try { now = this.clock.nowMs(); } catch { return { status: 'unavailable' }; }
    // Written as "not within" so a clock reading that is not a number (NaN) fails closed, never open.
    if (!(Math.abs(now - message.issuedAtMs) <= AEEP_REVOCATION_MAX_SKEW_MS)) return { status: 'rejected', reason: 'stale-message' };
    try {
      const done = this.ledger.revokeAeepFence(message.taskId, message.fence, message.nonce, now);
      return { status: 'acknowledged', effect: done.effect, replayed: done.kind === 'replayed' };
    } catch { return { status: 'unavailable' }; }
  }
}
