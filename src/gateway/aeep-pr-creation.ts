import { parseAeepDispatch, type Dispatch } from './aeep-receipt';
import type { AeepPrIntent, SqliteJobLedger } from '../ledger/job-ledger';

export interface AeepPrEffectAuthority {
  permitsCreation(dispatch: Dispatch, intent: AeepPrIntent, signal?: AbortSignal): Promise<boolean>;
}

/** A trusted effect receiver must validate current authority atomically at its resource mutation boundary.
 * There is deliberately no default implementation or generic PR opener behind this port. */
export interface AeepPrEffectReceiver {
  createOnce(dispatch: Dispatch, intent: AeepPrIntent, signal?: AbortSignal): Promise<void>;
}

/** A one-shot orchestration boundary. Any reserved attempt is uncertain until the separate read-only observer binds it. */
export class AeepPrCreation {
  constructor(private readonly ledger: Pick<SqliteJobLedger, 'lookupAeepDispatch' | 'reserveAeepPrAttempt' | 'isAeepPrAttemptPending'>,
    private readonly authority: AeepPrEffectAuthority, private readonly receiver: AeepPrEffectReceiver) {}

  async attempt(input: unknown, jobId: string, headSha: string, signal?: AbortSignal):
    Promise<'denied' | 'unresolved' | 'conflict' | 'already-bound'> {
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
