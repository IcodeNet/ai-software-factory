import { AEEP_PR_REPAIR_INTERVAL_MS, startAeepPrRepairJob, unresolvedKeysPastWindow, type AeepRepairJobDeps, type AeepRepairLedgerReader,
  type AeepRepairLedgerSnapshot, type AeepRepairPolicy, type AeepRepairPullRequestSource, type AeepRepairReconciler,
  type AeepRepairScheduler, type AeepRepairSink } from './aeep-pr-repair';
import type { SqliteJobLedger } from '../ledger/job-ledger';
import type { AeepPrReconcileResult } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';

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

/** One dispatch the observer should look at again: the order, its job and the head commit the order approved. The
 * ledger keeps only hashes of these, so the embedding host that holds the orders supplies them. */
export interface AeepReconcileTarget { dispatch: unknown; jobId: string; headSha: string }

export interface AeepReconcileSource {
  pending(): Promise<readonly AeepReconcileTarget[]>;
  reconcile(target: AeepReconcileTarget, signal?: AbortSignal): Promise<AeepPrReconcileResult>;
}

/** The answers that mean the read completed. `unresolved` is "read, and nothing matched"; `unreadable` and `denied` are not. */
const COMPLETED_LOOKS: ReadonlySet<string> = new Set(['bound', 'existing', 'conflict', 'missing', 'unresolved']);

/**
 * True only when both hold, so the job may close a stray as `unresolved-after-window`:
 * (a) every pending target was looked at and each look completed a read. `unreadable` (a failed request, an expired
 *     credential, a timeout, a full page, a read still pending), `denied`, a throw and any unknown answer do not count;
 * (b) every ledger key that is `unresolved` past the window is one of those targets. An empty or incomplete list of
 *     targets therefore never confirms.
 * The ledger is read after the looks, on the job's clock. Anything else returns false and the job flags instead of closing.
 */
export function createAeepRepairReconciler(source: AeepReconcileSource, ledger: Pick<SqliteJobLedger, 'listAeepRepairJobs'>,
  nowMs: () => number): AeepRepairReconciler {
  return { async reconcile(): Promise<boolean> {
    try {
      const targets = await source.pending();
      if (!Array.isArray(targets)) return false;
      const looked = new Set<string>();
      let complete = true;
      // Every target is still looked at after a failure, so the ones that can bind do.
      for (const target of targets) {
        try {
          const key = parseAeepDispatch(target.dispatch).key;
          if (COMPLETED_LOOKS.has(await source.reconcile(target))) looked.add(key); else complete = false;
        } catch { complete = false; }
      }
      if (!complete) return false;
      return unresolvedKeysPastWindow(ledger.listAeepRepairJobs(), nowMs()).every(key => looked.has(key));
    } catch { return false; }
  } };
}

export interface AeepRepairWiringOptions {
  /** `AEEP_PR_GATEWAY_ENABLED`. Off registers nothing: no task is added to the tick, so the job never runs. */
  enabled: boolean;
  ledger: Pick<SqliteJobLedger, 'listAeepRepairJobs'>;
  pullRequests: AeepRepairPullRequestSource;
  sink: AeepRepairSink;
  /** Where the observer's pending dispatches come from. The wiring builds the reconciler from it and the ledger, so the coverage check cannot be skipped. */
  reconcileSource: AeepReconcileSource;
  policy: AeepRepairJobDeps['policy'];
  nowMs?: () => number;
  tickEveryMs: number;
  /** A failed listing, a timed-out run and failed items are logged here, so a job that cannot work is never silent. */
  logger: { warn(fields: Record<string, unknown>, message: string): void };
  onResult?: Parameters<typeof startAeepPrRepairJob>[2];
  onTimeout?: () => void;
}

/** Registers the repair job on the shared tick, when `enabled`. Reconcile runs first inside the job, then repair.
 * Returns the tick to hand to the tick owner and a stop. */
export function wireAeepRepair(options: AeepRepairWiringOptions): { tick: () => Promise<void>; stop(): void } {
  if (options.enabled !== true) return { tick: async () => undefined, stop: () => undefined };
  const { scheduler, tick } = createTickScheduler(options.tickEveryMs);
  const nowMs = options.nowMs ?? (() => Date.now());
  const job = startAeepPrRepairJob(scheduler, {
    ledger: createLedgerRepairReader(options.ledger), pullRequests: options.pullRequests, sink: options.sink,
    reconcile: createAeepRepairReconciler(options.reconcileSource, options.ledger, nowMs),
    policy: options.policy satisfies Omit<AeepRepairPolicy, 'nowMs' | 'reconcileSucceeded'>, nowMs,
  }, result => {
    if (result.outcome === 'listing-failed') options.logger.warn({ reconciled: result.reconciled }, 'AEEP repair could not list pull requests, so it did nothing this run');
    if (result.failed.length > 0) options.logger.warn({ failed: result.failed }, 'AEEP repair could not finish some pull requests');
    options.onResult?.(result);
  }, () => { options.logger.warn({}, 'AEEP repair run timed out'); options.onTimeout?.(); });
  return { tick, stop: () => job.stop() };
}

export { AEEP_PR_REPAIR_INTERVAL_MS };
