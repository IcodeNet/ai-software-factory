import { parseAeepDispatch, type Dispatch } from './aeep-receipt';
import type { AeepPrBindingResult, AeepPrObservation, SqliteJobLedger } from '../ledger/job-ledger';

/** Read-only, trusted provider observation. It must not be sourced from agent output or PR body text. */
export interface ObservedPullRequest {
  repository: string;
  headRepository: string;
  headRef: string;
  baseSha: string;
  headSha: string;
  number: number;
}

export interface AeepPrObservationAuthority {
  permitsRead(dispatch: Dispatch, jobId: string, headSha: string, signal?: AbortSignal): Promise<boolean>;
}

export interface AeepPrObserver {
  /**
   * Must inspect the exact repository and deterministic branch, and reject ambiguous results. `undefined` means the read
   * completed and no single matching pull request was found. `'unreadable'` means the read did not complete (a failed
   * request, an expired credential, a timeout, a full page or an unparseable answer): nothing can be said about the
   * pull request, so a caller must never treat it as "found nothing".
   */
  observe(repository: string, headRef: string, signal?: AbortSignal): Promise<ObservedPullRequest | undefined | 'unreadable'>;
}

/** What `reconcile` returns besides a ledger result: `denied` (not permitted), `unresolved` (the read completed and
 * nothing matched) and `unreadable` (the read did not complete, so nothing is known). */
export type AeepPrReconcileResult = AeepPrBindingResult | 'denied' | 'unresolved' | 'unreadable';

/** Records evidence only. No PR creation, reopening, completion or external mutation. */
export class AeepPrBinding {
  constructor(private readonly ledger: Pick<SqliteJobLedger, 'lookupAeepDispatch' | 'bindAeepPullRequest'>,
    private readonly authority: AeepPrObservationAuthority, private readonly observer: AeepPrObserver) {}

  async reconcile(input: unknown, jobId: string, headSha: string, signal?: AbortSignal): Promise<AeepPrReconcileResult> {
    try {
      const dispatch = parseAeepDispatch(input);
      if (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 256 ||
          !/^[a-f0-9]{40}$/.test(headSha) || headSha === dispatch.order.baseSha) return 'denied';
      const bound = () => {
        const receipt = this.ledger.lookupAeepDispatch(dispatch.key);
        return receipt?.state === 'quarantined' && receipt.jobId === jobId &&
          receipt.dispatchKey === dispatch.key && receipt.payloadSha256 === dispatch.payloadSha256;
      };
      const permitted = async () => !signal?.aborted && bound() &&
        await this.authority.permitsRead(dispatch, jobId, headSha, signal) === true && !signal?.aborted && bound();
      if (!await permitted()) return 'denied';
      const repository = dispatch.order.repository;
      const headRef = 'refs/heads/aeep/' + dispatch.key;
      const remote = await this.observer.observe(repository, headRef, signal);
      if (remote === 'unreadable') return 'unreadable';
      if (!remote || remote.repository !== repository || remote.headRepository !== repository ||
          remote.headRef !== headRef || remote.baseSha !== dispatch.order.baseSha || remote.headSha !== headSha ||
          !Number.isSafeInteger(remote.number) || remote.number < 1) return 'unresolved';
      const observation: AeepPrObservation = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256,
        jobId, repository, baseSha: dispatch.order.baseSha, headSha, pullRequestNumber: remote.number };
      if (!await permitted() || signal?.aborted) return 'denied';
      return this.ledger.bindAeepPullRequest(observation);
    } catch { return 'unreadable'; }
  }
}
