import type { AeepHoldClearResult, AeepOpenObservationResult, AeepSettlementResult, SqliteJobLedger } from '../ledger/job-ledger';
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

/** Where a warning goes when later evidence contradicts a settlement. */
export interface AeepSettlementLogger { warn(fields: Record<string, unknown>, message: string): void }

const CONTRADICTION_WARNING = 'AEEP evidence contradicts a settled reassignment hold; the first record stands and the status reads landed-after-settlement';

export type AeepObserverSettleResult = AeepSettlementResult | { kind: 'refused'; reason: 'invalid' } | { kind: 'unavailable' };
export type AeepClearHoldResult = AeepHoldClearResult | { kind: 'invalid' } | { kind: 'unavailable' };

/**
 * Settles a reassignment hold (issue #105, "Operator recovery for a reassignment hold"). After a revoked "started"
 * attempt the acknowledgement says an effect may be in flight; this core records what is known instead, either from
 * the observer's settlement read, or from an operator who was authenticated by the caller. The repair job's closing
 * record settles through `createLedgerCloseRecords`, with the same read. Nothing here calls the code host except through the observer.
 */
export class AeepSettlementCore {
  constructor(
    private readonly ledger: Pick<SqliteJobLedger, 'settleAeepEffect' | 'clearAeepHold'>,
    private readonly observer: AeepSettlementObserver | undefined,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly logger?: AeepSettlementLogger,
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
    let result: AeepSettlementResult;
    try { result = this.ledger.settleAeepEffect(key, { source: 'observer', observedAtMs, pullRequests }, this.nowMs(), AEEP_SETTLEMENT_QUIET_MS); } catch { return { kind: 'unavailable' }; }
    if (result.kind === 'contradicts-settlement') this.logger?.warn({ jobId: result.jobId, outcome: result.outcome, source: 'observer' }, CONTRADICTION_WARNING);
    return result;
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

/** The settlement read the repair job's closing record uses: the observer and the repository it is pinned to. */
export interface AeepCloseRecordSettlement { observer: AeepSettlementObserver; repository: string }

/**
 * The repair job's closing record over the ledger: write the record, then read every pull request on the head in any
 * state, after the close, and settle only from that list. The list proves the pull request is still closed (a reopen is
 * refused as `pull-request-open`) and that the head had no other pull request the repair job did not close
 * (`closed-elsewhere`). Without the read, or when it is unreadable, the record is kept and the hold waits for a later
 * read or a person. `observeOpen` passes the job's own listing of an open pull request to the ledger before any close,
 * so a reopen on a key that is already settled brings the hold back even when the job then closes it again.
 */
export function createLedgerCloseRecords(ledger: Pick<SqliteJobLedger, 'recordAeepRepairClose' | 'settleAeepEffect'> & Partial<Pick<SqliteJobLedger, 'recordAeepOpenObservation'>>,
  nowMs: () => number, settlement?: AeepCloseRecordSettlement, logger?: AeepSettlementLogger): {
    record(key: string, pullRequestNumber: number, listedAtMs: number): Promise<AeepSettlementResult>;
    observeOpen?(key: string, pullRequestNumber: number, listedAtMs: number): Promise<AeepOpenObservationResult> } {
  const recordOpen = ledger.recordAeepOpenObservation;
  return { ...(recordOpen === undefined ? {} : { async observeOpen(key: string, pullRequestNumber: number, listedAtMs: number) {
    const seen = recordOpen.call(ledger, key, pullRequestNumber, listedAtMs, nowMs());
    if (seen.kind === 'contradicts-settlement') logger?.warn({ jobId: seen.jobId, outcome: seen.outcome, source: 'repair-listing' }, CONTRADICTION_WARNING);
    return seen;
  } }), async record(key, pullRequestNumber, listedAtMs) {
    const recorded = ledger.recordAeepRepairClose(key, pullRequestNumber, listedAtMs, nowMs());
    if (recorded.kind === 'contradicts-settlement') {
      logger?.warn({ jobId: recorded.jobId, outcome: recorded.outcome, source: 'repair' }, CONTRADICTION_WARNING);
      return recorded;
    }
    if (settlement === undefined) return { kind: 'refused', reason: 'no-evidence' };
    return settleHeadFromObserver(ledger, settlement, key, nowMs, logger);
  } };
}

/**
 * One settlement read of a key's whole head in the pinned repository, then the ledger's settlement step on that list. An
 * unreadable or failed read is `no-evidence` and writes nothing. A ledger that throws throws, so the caller decides.
 */
export async function settleHeadFromObserver(ledger: Pick<SqliteJobLedger, 'settleAeepEffect'>, settlement: AeepCloseRecordSettlement, key: string,
  nowMs: () => number, logger?: AeepSettlementLogger, signal?: AbortSignal): Promise<AeepSettlementResult> {
  // Taken before the read starts, as in the core, so a slow read can only make the list look older.
  const observedAtMs = nowMs();
  const pullRequests = await settlement.observer.listForSettlement(settlement.repository, `refs/heads/aeep/${key}`, ...(signal === undefined ? [] : [signal] as const)).catch(() => 'unreadable' as const);
  if (!Array.isArray(pullRequests) || signal?.aborted === true) return { kind: 'refused', reason: 'no-evidence' };
  const result = ledger.settleAeepEffect(key, { source: 'observer', observedAtMs, pullRequests }, nowMs(), AEEP_SETTLEMENT_QUIET_MS);
  if (result.kind === 'contradicts-settlement') logger?.warn({ jobId: result.jobId, outcome: result.outcome, source: 'observer' }, CONTRADICTION_WARNING);
  return result;
}
