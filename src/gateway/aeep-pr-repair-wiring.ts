import { AEEP_CLOSE_CLAIM_RETENTION_MS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN, AEEP_PR_REPAIR_INTERVAL_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS, AEEP_PR_UNRESOLVED_WINDOW_MS, startAeepPrRepairJob, type AeepCloseClaims, type AeepRepairHousekeeping, type AeepRepairJobDeps, type AeepRepairLedgerReader,
  type AeepRepairLedgerSnapshot, type AeepRepairPolicy, type AeepRepairPullRequestSource, type AeepRepairReconciler,
  type AeepRepairScheduler, type AeepRepairSink, AEEP_BRANCH_FLAG_MEANINGS } from './aeep-pr-repair';
import type { SqliteJobLedger } from '../ledger/job-ledger';
import type { AeepPrReconcileResult } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';
import { AEEP_REVOCATION_NONCE_RETENTION_MS } from './aeep-pr-gateway';
import type { RemoteBranchPort } from '../ports/vcs';
import { createLedgerCloseRecords, type AeepSettlementObserver } from './aeep-settlement';
import { createAeepSettlementSweep } from './aeep-settlement-sweep';

/**
 * Rides the factory's one existing periodic tick (the 15-minute check in `src/scan/wire.ts`) instead of starting a
 * timer of its own. `every` only registers the task; the tick owner calls `tick`. The interval the job asks for must
 * equal the tick's, so the repair job really runs every 15 minutes (ADR 0139, Decision 3).
 */
export function createTickScheduler(tickEveryMs: number): { scheduler: AeepRepairScheduler; tick: () => Promise<void> } {
  const tasks = new Set<() => Promise<void>>();
  return {
    scheduler: {
      every(intervalMs, task) {
        if (intervalMs !== tickEveryMs) throw new Error('the repair job interval must equal the shared tick interval');
        tasks.add(task);
        return { stop: () => { tasks.delete(task); } };
      },
      after(delayMs, task) {
        const timer = setTimeout(task, delayMs);
        timer.unref();
        return { cancel: () => clearTimeout(timer) };
      },
    },
    tick: async () => { await Promise.all([...tasks].map(task => task().catch(() => undefined))); },
  };
}

/** The ledger read. A throw is an unavailable ledger, never an empty one. */
export function createLedgerRepairReader(ledger: Pick<SqliteJobLedger, 'listAeepRepairJobs'>): AeepRepairLedgerReader {
  return { async read(): Promise<AeepRepairLedgerSnapshot> {
    try { return { ok: true, jobs: ledger.listAeepRepairJobs() }; } catch { return { ok: false }; }
  } };
}

/** The ledger methods the close claim needs. */
export type AeepCloseClaimLedger = Pick<SqliteJobLedger, 'claimAeepClose' | 'beginAeepClose' | 'completeAeepCloseClaim' | 'releaseAeepCloseClaim' | 'markAeepCloseUnconfirmed'>;

/**
 * The close claim over the ledger. The window is the 10-minute limit for an unanswered request, and the lease is the run
 * timeout: a claim older than that belongs to a run that crashed or was abandoned, and may be taken over. `nowMs` must be
 * the clock the ledger's start times use, the same one the job reads.
 */
export function createLedgerCloseClaims(ledger: AeepCloseClaimLedger, nowMs: () => number): AeepCloseClaims {
  return {
    async claim(key, pullRequestNumber) { return ledger.claimAeepClose(key, pullRequestNumber, nowMs(), AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS); },
    async begin(claim) { return ledger.beginAeepClose(claim, nowMs(), AEEP_PR_REPAIR_RUN_TIMEOUT_MS); },
    async complete(claim) { ledger.completeAeepCloseClaim(claim, nowMs()); },
    async release(claim) { ledger.releaseAeepCloseClaim(claim, nowMs()); },
    async markUnconfirmed(claim) { ledger.markAeepCloseUnconfirmed(claim, nowMs()); },
  };
}

/**
 * Old-record cleanup over the ledger. Spent revocation nonces are kept for `AEEP_REVOCATION_NONCE_RETENTION_MS` (twice the
 * message-age limit, so a replay inside the window is always still recognised) and settled close claims for
 * `AEEP_CLOSE_CLAIM_RETENTION_MS`. Each call deletes at most `AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN` rows, oldest first.
 */
export function createLedgerHousekeeping(ledger: Pick<SqliteJobLedger, 'pruneAeepRevocationNonces' | 'pruneAeepCloseClaims'>): AeepRepairHousekeeping {
  return {
    pruneRevocationNonces: nowMs => ledger.pruneAeepRevocationNonces(nowMs, AEEP_REVOCATION_NONCE_RETENTION_MS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN),
    pruneCloseClaims: nowMs => ledger.pruneAeepCloseClaims(nowMs, AEEP_CLOSE_CLAIM_RETENTION_MS, AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN),
  };
}

/** One dispatch the observer should look at again: the order, its job and the head commit the order approved. The
 * ledger keeps only hashes of these, so the embedding host that holds the orders supplies them. */
export interface AeepReconcileTarget { dispatch: unknown; jobId: string; headSha: string }

export interface AeepReconcileSource {
  pending(): Promise<readonly AeepReconcileTarget[]>;
  reconcile(target: AeepReconcileTarget, signal?: AbortSignal): Promise<AeepPrReconcileResult>;
}

/** The answers that mean the read completed and the ledger is consistent. `unresolved` is "read, and nothing matched".
 * `unreadable` and `denied` are not completed reads, and `conflict` (a match the ledger refused to record) and `missing`
 * (no such job in the ledger) mean something is inconsistent, so none of those counts. */
const COMPLETED_LOOKS: ReadonlySet<string> = new Set(['bound', 'existing', 'unresolved']);

/**
 * Returns the ledger keys whose look completed a read. The job closes an `unresolved` stray only for a key in this set,
 * so an empty or short pending list, a key that was never looked at and one refused look each affect only their own
 * keys, and a key that crosses the window after this runs is still never closed unlooked. A target that is looked at
 * fails alone: every target is still looked at, so the ones that can bind do.
 */
export function createAeepRepairReconciler(source: AeepReconcileSource): AeepRepairReconciler {
  return { async reconcile(): Promise<ReadonlySet<string>> {
    const looked = new Set<string>();
    // A pending list that cannot be read throws, so the run's reconcile step counts as failed: no stray branch is deleted in
    // that run. The job already treats a throw as "no key was looked at", so no close changes (only an `unresolved` close depends on the returned set, and it needs its own key in it; the other
    // closes do not look at it). Only the reads of single targets are isolated below.
    const targets = await source.pending();
    if (!Array.isArray(targets)) throw new Error('the pending list is not a list');
    for (const target of targets) {
      try {
        const key = parseAeepDispatch(target.dispatch).key;
        if (COMPLETED_LOOKS.has(await source.reconcile(target))) looked.add(key);
      } catch { /* this key is not looked at */ }
    }
    return looked;
  } };
}

export interface AeepRepairWiringOptions {
  /** `AEEP_PR_GATEWAY_ENABLED`. Off registers nothing: no task is added to the tick, so the job never runs. */
  enabled: boolean;
  ledger: Pick<SqliteJobLedger, 'listAeepRepairJobs'> & AeepCloseClaimLedger & Partial<Pick<SqliteJobLedger, 'pruneAeepRevocationNonces' | 'pruneAeepCloseClaims'>>
    & Partial<Pick<SqliteJobLedger, 'recordAeepRepairClose' | 'settleAeepEffect' | 'recordAeepOpenObservation' | 'lookupAeepDispatch' | 'readAeepEffect'>>;
  /** Removes stray `aeep/<key>` branches with no open pull request. Without it the job never touches a branch. */
  branches?: RemoteBranchPort;
  /** The read-only settlement read of a whole head in any state. Without it a closing record is kept but settles nothing,
   * and no settlement sweep runs. */
  settlementObserver?: AeepSettlementObserver;
  /** The head commit the order approved for a key (the host's order source). Optional: the code host's push record is the other proof. */
  approvedHeadSha?: (key: string) => Promise<string | undefined>;
  pullRequests: AeepRepairPullRequestSource;
  sink: AeepRepairSink;
  /** Where the observer's pending dispatches come from. The wiring builds the reconciler from it, and the plan closes only for keys it looked at, so the coverage check cannot be skipped. */
  reconcileSource: AeepReconcileSource;
  policy: AeepRepairJobDeps['policy'];
  nowMs?: () => number;
  tickEveryMs: number;
  /** A failed listing, a timed-out run and failed items are logged here, so a job that cannot work is never silent. */
  logger: { warn(fields: Record<string, unknown>, message: string): void; info?(fields: Record<string, unknown>, message: string): void };
  onResult?: Parameters<typeof startAeepPrRepairJob>[2];
  onTimeout?: () => void;
}

/** Registers the repair job on the shared tick, when `enabled`. Reconcile runs first inside the job, then repair.
 * Returns the tick to hand to the tick owner and a stop. */
export function wireAeepRepair(options: AeepRepairWiringOptions): { tick: () => Promise<void>; stop(): void } {
  if (options.enabled !== true) return { tick: async () => undefined, stop: () => undefined };
  const { scheduler, tick } = createTickScheduler(options.tickEveryMs);
  let stopped = false;
  const nowMs = options.nowMs ?? (() => Date.now());
  const job = startAeepPrRepairJob(scheduler, {
    ledger: createLedgerRepairReader(options.ledger), closeClaims: createLedgerCloseClaims(options.ledger, nowMs), pullRequests: options.pullRequests, sink: options.sink,
    reconcile: createAeepRepairReconciler(options.reconcileSource),
    ...(options.branches === undefined ? {} : { branches: options.branches }),
    ...(options.approvedHeadSha === undefined ? {} : { approvedHeadSha: options.approvedHeadSha }),
    ...(options.ledger.pruneAeepRevocationNonces === undefined || options.ledger.pruneAeepCloseClaims === undefined ? {}
      : { housekeeping: createLedgerHousekeeping({ pruneAeepRevocationNonces: options.ledger.pruneAeepRevocationNonces.bind(options.ledger),
        pruneAeepCloseClaims: options.ledger.pruneAeepCloseClaims.bind(options.ledger) }) }),
    // A ledger that can record a close gets the closing record; with the settlement read, a revoked key's hold can then settle (issue #105).
    ...(options.ledger.recordAeepRepairClose === undefined || options.ledger.settleAeepEffect === undefined ? {}
      : { closeRecords: createLedgerCloseRecords({ recordAeepRepairClose: options.ledger.recordAeepRepairClose.bind(options.ledger),
        settleAeepEffect: options.ledger.settleAeepEffect.bind(options.ledger),
        ...(options.ledger.recordAeepOpenObservation === undefined ? {} : { recordAeepOpenObservation: options.ledger.recordAeepOpenObservation.bind(options.ledger) }) }, nowMs,
        options.settlementObserver === undefined ? undefined : { observer: options.settlementObserver, repository: options.policy.repository }, options.logger) }),
    policy: options.policy satisfies Omit<AeepRepairPolicy, 'nowMs' | 'reconciledKeys'>, nowMs,
  }, result => {
    if (result.outcome === 'listing-failed') options.logger.warn({ reconciled: result.reconciled }, 'AEEP repair could not list pull requests, so it did nothing this run');
    if (result.failed.length > 0) options.logger.warn({ failed: result.failed }, 'AEEP repair could not finish some pull requests');
    const branches = result.branches;
    if (branches?.listingFailed === true) options.logger.warn({}, 'AEEP repair could not list branches, so it removed none this run');
    if (branches !== undefined && branches.flagged.length > 0) {
      options.logger.warn({ branches: branches.flagged.map(b => ({ name: b.name, reason: b.reason, meaning: AEEP_BRANCH_FLAG_MEANINGS[b.reason] })) }, 'AEEP repair needs a person to look at some branches');
    }
    if (branches !== undefined && branches.failed.length > 0) options.logger.warn({ failed: branches.failed }, 'AEEP repair could not remove some branches');
    if (branches !== undefined && branches.deleted.length > 0) options.logger.info?.({ deleted: branches.deleted, deletedHeads: branches.deletedHeads }, 'AEEP repair removed stray branches');
    options.onResult?.(result);
  }, () => { options.logger.warn({}, 'AEEP repair run timed out'); options.onTimeout?.(); });
  const sweep = settlementSweep(options, scheduler, nowMs);
  // The sweep runs after the repair run, so it usually reads a head after this run's closes. A run that timed out may still be
  // working beside it; what keeps that safe is the ledger's checks (`pull-request-open`, `closed-elsewhere`, `listed-before-close`), not the order.
  return { tick: async () => { await tick(); if (!stopped) await sweep?.run().catch(() => undefined); }, stop: () => { stopped = true; job.stop(); } };
}

/** The settlement sweep for held keys the repair job did not close (ADR 0144), when the ledger and the settlement read allow it. */
function settlementSweep(options: AeepRepairWiringOptions, scheduler: AeepRepairScheduler, nowMs: () => number) {
  const { ledger, settlementObserver } = options;
  if (settlementObserver === undefined || ledger.settleAeepEffect === undefined || ledger.lookupAeepDispatch === undefined || ledger.readAeepEffect === undefined) return undefined;
  return createAeepSettlementSweep({ ledger: { listAeepRepairJobs: ledger.listAeepRepairJobs.bind(ledger), lookupAeepDispatch: ledger.lookupAeepDispatch.bind(ledger),
    readAeepEffect: ledger.readAeepEffect.bind(ledger), settleAeepEffect: ledger.settleAeepEffect.bind(ledger) },
  settlement: { observer: settlementObserver, repository: options.policy.repository }, nowMs, after: (ms, task) => scheduler.after(ms, task), logger: options.logger });
}

export { AEEP_PR_REPAIR_INTERVAL_MS };
