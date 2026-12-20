import { AEEP_PR_REPAIR_INTERVAL_MS, startAeepPrRepairJob, type AeepRepairJobDeps, type AeepRepairLedgerReader,
  type AeepRepairLedgerSnapshot, type AeepRepairPolicy, type AeepRepairPullRequestSource, type AeepRepairReconciler,
  type AeepRepairScheduler, type AeepRepairSink } from './aeep-pr-repair';
import type { AeepPrBindingResult, SqliteJobLedger } from '../ledger/job-ledger';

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
  reconcile(target: AeepReconcileTarget, signal?: AbortSignal): Promise<AeepPrBindingResult | 'denied' | 'unresolved'>;
}

/** True only when every pending target was looked at. A target the observer found nothing for (`unresolved`) still
 * counts as looked at; `denied`, a throw, or a source that cannot list its targets does not, so the job flags instead of closing. */
export function createAeepRepairReconciler(source: AeepReconcileSource): AeepRepairReconciler {
  return { async reconcile(): Promise<boolean> {
    try {
      for (const target of await source.pending()) {
        if (await source.reconcile(target) === 'denied') return false;
      }
      return true;
    } catch { return false; }
  } };
}

export interface AeepRepairWiringOptions {
  ledger: Pick<SqliteJobLedger, 'listAeepRepairJobs'>;
  pullRequests: AeepRepairPullRequestSource;
  sink: AeepRepairSink;
  reconcile: AeepRepairReconciler;
  policy: AeepRepairJobDeps['policy'];
  nowMs?: () => number;
  tickEveryMs: number;
  onResult?: Parameters<typeof startAeepPrRepairJob>[2];
  onTimeout?: () => void;
}

/** Registers the repair job on the shared tick. Reconcile runs first inside the job, then repair. Returns the tick to
 * hand to the tick owner and a stop. */
export function wireAeepRepair(options: AeepRepairWiringOptions): { tick: () => Promise<void>; stop(): void } {
  const { scheduler, tick } = createTickScheduler(options.tickEveryMs);
  const job = startAeepPrRepairJob(scheduler, {
    ledger: createLedgerRepairReader(options.ledger), pullRequests: options.pullRequests, sink: options.sink,
    reconcile: options.reconcile, policy: options.policy satisfies Omit<AeepRepairPolicy, 'nowMs' | 'reconcileSucceeded'>,
    nowMs: options.nowMs ?? (() => Date.now()),
  }, options.onResult, options.onTimeout);
  return { tick, stop: () => job.stop() };
}

export { AEEP_PR_REPAIR_INTERVAL_MS };
