import { parseAeepDispatch, type Dispatch } from './aeep-receipt';
import type { AeepPrIntent, SqliteJobLedger } from '../ledger/job-ledger';

export interface AeepPrEffectAuthority {
  permitsCreation(dispatch: Dispatch, intent: AeepPrIntent, signal?: AbortSignal): Promise<boolean>;
}

/** Why no pull request is created. `gateway-not-built`: the code host cannot check the fence, digest and job id in
 * one request (ADR 0139), so creation waits for the single-writer gateway that makes that decision. */
export type AeepPrEffectBlockReason = 'gateway-not-built';

export type AeepPrEffectReadiness = { ready: true } | { ready: false; reason: AeepPrEffectBlockReason };

/** The receiver to pass until the gateway exists. Nothing in production mounts `AeepPrCreation` yet (it is built
 * only in tests), so no code path wires any receiver today. It reports the block, so a caller sees "blocked" and
 * never a silent no-op. */
export const blockedAeepPrEffectReceiver: AeepPrEffectReceiver = Object.freeze({
  readiness: (): AeepPrEffectReadiness => ({ ready: false, reason: 'gateway-not-built' }),
  async createOnce(): Promise<void> { throw new Error('AEEP pull-request creation is blocked: gateway-not-built'); },
});

/** A trusted effect receiver must validate current authority atomically at its resource mutation boundary.
 * There is deliberately no generic PR opener behind this port. A receiver says whether it can act at all, so a
 * blocked effect is refused before any authority check or ledger reservation. */
export interface AeepPrEffectReceiver {
  readiness(): AeepPrEffectReadiness;
  createOnce(dispatch: Dispatch, intent: AeepPrIntent, signal?: AbortSignal): Promise<void>;
}

/** A one-shot orchestration boundary. Any reserved attempt is uncertain until the separate read-only observer binds it. */
export class AeepPrCreation {
  constructor(private readonly ledger: Pick<SqliteJobLedger, 'lookupAeepDispatch' | 'reserveAeepPrAttempt' | 'isAeepPrAttemptPending'>,
    private readonly authority: AeepPrEffectAuthority, private readonly receiver: AeepPrEffectReceiver) {}

  /** Why the effect is blocked, or `{ ready: true }`. */
  readiness(): AeepPrEffectReadiness { return this.receiver.readiness(); }

  async attempt(input: unknown, jobId: string, headSha: string, signal?: AbortSignal):
    Promise<'blocked' | 'denied' | 'unresolved' | 'conflict' | 'already-bound'> {
    // Before any reservation: a blocked effect must not burn the one-shot marker the gateway will need.
    // A receiver that throws or reports anything but `ready: true` is treated as not ready, so `attempt` never rejects.
    let ready = false;
    try { ready = this.receiver.readiness().ready === true; } catch { ready = false; }
    if (!ready) return 'blocked';
    try {
      const dispatch = parseAeepDispatch(input);
      if (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 256 ||
          !/^[a-f0-9]{40}$/.test(headSha) || headSha === dispatch.order.baseSha) return 'denied';
      const intent = Object.freeze({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId,
        repository: dispatch.order.repository, baseSha: dispatch.order.baseSha, headSha });
      const bound = () => {
        const receipt = this.ledger.lookupAeepDispatch(dispatch.key);
        return receipt?.state === 'quarantined' && receipt.jobId === jobId &&
          receipt.dispatchKey === dispatch.key && receipt.payloadSha256 === dispatch.payloadSha256;
      };
      const permitted = async () => !signal?.aborted && bound() &&
        await this.authority.permitsCreation(dispatch, intent, signal) === true && !signal?.aborted && bound();
      if (!await permitted() || signal?.aborted) return 'denied';
      const reservation = this.ledger.reserveAeepPrAttempt(intent);
      if (reservation === 'conflict' || reservation === 'already-bound') return reservation;
      if (reservation !== 'reserved' || !await permitted() || signal?.aborted || !this.ledger.isAeepPrAttemptPending(intent)) return 'unresolved';
      await this.receiver.createOnce(dispatch, intent, signal);
      // Even a clean return is not proof of provider state. Never retry; reconcile by independent read.
      return 'unresolved';
    } catch { return 'unresolved'; }
  }
}
