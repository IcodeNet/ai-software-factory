import type { AeepHoldClearResult, AeepSettlementResult, SqliteJobLedger } from '../ledger/job-ledger';
import { AEEP_PR_UNRESOLVED_WINDOW_MS } from './aeep-pr-repair';
import { parseAeepDispatch } from './aeep-receipt';

/**
 * How long after any end the evidence must wait before it can settle a hold: the same 10 minutes as the in-flight
 * limit. A request the gateway stopped waiting for may still be answered, and a list read straight after a write can
 * lag behind it, so a read just after the end could miss a pull request. A design default in code, not an owner decision.
 */
export const AEEP_SETTLEMENT_QUIET_MS = AEEP_PR_UNRESOLVED_WINDOW_MS;

/**
 * The read-only observer's settlement read: every pull request in any state whose head is the key's branch, by any
 * author and onto any base. `'unreadable'` means the read did not complete (or the list may be cut off), so nothing is known.
 */
export interface AeepSettlementObserver {
  listForSettlement(repository: string, headRef: string, signal?: AbortSignal): Promise<ReadonlyArray<{ number: number; open: boolean }> | 'unreadable'>;
}

export type AeepObserverSettleResult = AeepSettlementResult | { kind: 'refused'; reason: 'invalid' } | { kind: 'unavailable' };
export type AeepClearHoldResult = AeepHoldClearResult | { kind: 'invalid' } | { kind: 'unavailable' };

/**
 * Settles a reassignment hold (issue #105, "Operator recovery for a reassignment hold"). After a revoked "started"
 * attempt the acknowledgement says an effect may be in flight; this core records what is known instead, either from
 * the observer's settlement read, or from an operator who was authenticated by the caller. The repair job's closing
 * record settles through `createLedgerCloseRecords`. Nothing here calls the code host except through the observer.
 */
export class AeepSettlementCore {
  constructor(
    private readonly ledger: Pick<SqliteJobLedger, 'settleAeepEffect' | 'clearAeepHold'>,
    private readonly observer: AeepSettlementObserver | undefined,
    private readonly nowMs: () => number = () => Date.now(),
  ) {}

  async settleFromObserver(input: unknown, signal?: AbortSignal): Promise<AeepObserverSettleResult> {
    let key: string;
    let repository: string;
    try { const dispatch = parseAeepDispatch(input); key = dispatch.key; repository = dispatch.order.repository; } catch { return { kind: 'refused', reason: 'invalid' }; }
    if (this.observer === undefined) return { kind: 'refused', reason: 'no-evidence' };
    let pullRequests: Awaited<ReturnType<AeepSettlementObserver['listForSettlement']>>;
    let observedAtMs: number;
    try {
      // Taken before the read starts, so a slow read can only make the evidence look older than it is, never newer.
      observedAtMs = this.nowMs();
      pullRequests = await this.observer.listForSettlement(repository, `refs/heads/aeep/${key}`, signal);
    } catch { return { kind: 'refused', reason: 'no-evidence' }; }
    if (!Array.isArray(pullRequests)) return { kind: 'refused', reason: 'no-evidence' };
    try { return this.ledger.settleAeepEffect(key, { source: 'observer', observedAtMs, pullRequests }, this.nowMs(), AEEP_SETTLEMENT_QUIET_MS); } catch { return { kind: 'unavailable' }; }
  }

  /** The operator path. The caller authenticates the operator first; an invalid handle or reason is refused here. */
  clearHold(jobId: string, operator: string, reason: string): AeepClearHoldResult {
    let nowMs: number;
    try { nowMs = this.nowMs(); } catch { return { kind: 'unavailable' }; }
    try { return this.ledger.clearAeepHold(jobId, operator, reason, nowMs, AEEP_PR_UNRESOLVED_WINDOW_MS); } catch (error) {
      return error instanceof Error && error.message === 'Invalid hold clearance' ? { kind: 'invalid' } : { kind: 'unavailable' };
    }
  }
}

/**
 * The repair job's closing record over the ledger: write the record, then try to settle the hold from it. A refusal
 * (for example a close listed before the calls ended) leaves the hold for the observer or a person.
 */
export function createLedgerCloseRecords(ledger: Pick<SqliteJobLedger, 'recordAeepRepairClose' | 'settleAeepEffect'>, nowMs: () => number): { record(key: string, pullRequestNumber: number, listedAtMs: number): Promise<void> } {
  return { async record(key, pullRequestNumber, listedAtMs) {
    ledger.recordAeepRepairClose(key, pullRequestNumber, listedAtMs, nowMs());
    ledger.settleAeepEffect(key, { source: 'repair' }, nowMs(), AEEP_SETTLEMENT_QUIET_MS);
  } };
}
