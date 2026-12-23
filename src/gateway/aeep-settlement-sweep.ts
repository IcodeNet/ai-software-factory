import type { AeepSettlementOutcome, AeepSettlementRefusal, SqliteJobLedger } from '../ledger/job-ledger';
import { AEEP_PR_REPAIR_RUN_TIMEOUT_MS } from './aeep-pr-repair';
import { AEEP_SETTLEMENT_QUIET_MS, settleHeadFromObserver, type AeepCloseRecordSettlement, type AeepSettlementLogger } from './aeep-settlement';

/** How many held keys one sweep reads at most, least recently read first, so a backlog cannot exhaust the code host's rate limit. A design default in code. */
export const AEEP_SETTLEMENT_SWEEP_MAX_PER_RUN = 10;

/** The ledger reads and the one write the sweep uses. The write is the ledger's own settlement step, which re-checks every rule. */
export type AeepSettlementSweepLedger = Pick<SqliteJobLedger, 'listAeepRepairJobs' | 'lookupAeepDispatch' | 'readAeepEffect' | 'settleAeepEffect'>;

/** Logged when every settlement read in a run had no evidence: often a lasting repository mismatch, not a passing outage. */
export const AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING =
  'AEEP settlement sweep read no held head this run; check that the repository setting matches the code host\'s spelling, letter case included, and that the repository was not renamed or transferred. A code host that was unavailable for the whole run, or a head with a full page of pull requests, gives the same warning';

/** What one sweep did. Ids are job ids, never request text. `deferred` counts held keys left for the next sweep by the cap. */
export type AeepSettlementSweepResult =
  | { kind: 'swept'; settled: Array<{ jobId: string; outcome: AeepSettlementOutcome }>; refused: Array<{ jobId: string; reason: AeepSettlementRefusal }>;
      contradicted: string[]; failed: string[]; deferred: number }
  | { kind: 'ledger-unreadable' } | { kind: 'busy' } | { kind: 'timeout' };

export interface AeepSettlementSweepDeps {
  ledger: AeepSettlementSweepLedger;
  /** The observer's settlement read and the one repository every effect is pinned to. */
  settlement: AeepCloseRecordSettlement;
  nowMs: () => number;
  /** Starts the run timer; the tick scheduler's `after`. */
  after: (delayMs: number, task: () => void) => { cancel(): void };
  logger: AeepSettlementLogger & { info?(fields: Record<string, unknown>, message: string): void };
  maxPerRun?: number;
}

interface HeldKey { key: string; jobId: string; sinceMs: number }

/**
 * Lists the keys whose hold still stands as `effect-may-be-in-flight` and whose gateway calls ended at least the quiet
 * period ago. A key whose calls are still open, or that has only a one-shot marker, is left alone: nothing can date
 * evidence after it, so only a person settles it (`aeep clear-hold`). A hold that came back (`landed-and-bound`,
 * `landed-after-settlement`) is left for a person too.
 */
function heldKeys(ledger: AeepSettlementSweepLedger, nowMs: number): HeldKey[] {
  const held: HeldKey[] = [];
  for (const job of ledger.listAeepRepairJobs()) {
    // A close the repair job may still be making on this key would make any list taken now incomplete.
    if (job.state !== 'revoked' || job.closeClaimOpen === true || job.sinceMs === undefined) continue;
    const effect = ledger.readAeepEffect(job.key);
    if (effect?.endedAtMs === undefined || nowMs < effect.endedAtMs + AEEP_SETTLEMENT_QUIET_MS) continue;
    const receipt = ledger.lookupAeepDispatch(job.key);
    if (receipt?.revokedEffect !== 'effect-may-be-in-flight') continue;
    held.push({ key: job.key, jobId: receipt.jobId, sinceMs: job.sinceMs });
  }
  return held;
}

/** Least recently read first, a key never read before ahead of all, then the oldest attempt. A key refused for a lasting
 * reason moves behind the others, so a few holds that cannot settle never starve the newer ones. */
function byTurn(lastRead: ReadonlyMap<string, number>) {
  return (a: HeldKey, b: HeldKey): number =>
    (lastRead.get(a.key) ?? -Infinity) - (lastRead.get(b.key) ?? -Infinity) || a.sinceMs - b.sinceMs || (a.key < b.key ? -1 : 1);
}

/**
 * The authoritative settlement step for a reassignment hold that the repair job did not close (issue #105, ADR 0144).
 * Each run reads the whole head `aeep/<key>` of every held key, in any state, from the pinned repository, and passes
 * that list to the ledger's settlement step, which records `did-not-land` or `closed-by-repair` only when its rules hold
 * and otherwise writes nothing. Nothing is settled on a timeout: a key that cannot be read stays held. Runs do not overlap.
 */
export function createAeepSettlementSweep(deps: AeepSettlementSweepDeps): { run(): Promise<AeepSettlementSweepResult> } {
  const max = Math.max(1, Math.floor(deps.maxPerRun ?? AEEP_SETTLEMENT_SWEEP_MAX_PER_RUN));
  let running = false;
  // When each key was last read, as a running count rather than a clock time, so a clock that stands still still rotates.
  // In memory only: after a restart every key is read again in age order, which is safe and rotates from there.
  const lastRead = new Map<string, number>();
  let reads = 0;

  // `read` counts the heads this run read, whatever the answer, so the no-evidence warning compares against every read.
  const sweep = async (signal: AbortSignal): Promise<{ outcome: AeepSettlementSweepResult; read: number }> => {
    let held: HeldKey[];
    try { held = heldKeys(deps.ledger, deps.nowMs()); } catch { return { outcome: { kind: 'ledger-unreadable' }, read: 0 }; }
    const stillHeld = new Set(held.map(h => h.key));
    // A key that leaves the held set (a close claim opens on it) and comes back counts as never read, so it is read first.
    for (const key of lastRead.keys()) if (!stillHeld.has(key)) lastRead.delete(key);
    held.sort(byTurn(lastRead));
    const result = { kind: 'swept' as const, settled: [] as Array<{ jobId: string; outcome: AeepSettlementOutcome }>,
      refused: [] as Array<{ jobId: string; reason: AeepSettlementRefusal }>, contradicted: [] as string[], failed: [] as string[], deferred: Math.max(0, held.length - max) };
    let read = 0;
    for (const { key, jobId } of held.slice(0, max)) {
      if (signal.aborted) break;
      lastRead.set(key, ++reads);
      read += 1;
      try {
        const answer = await settleHeadFromObserver(deps.ledger, deps.settlement, key, deps.nowMs, deps.logger, signal);
        if (answer.kind === 'settled') result.settled.push({ jobId, outcome: answer.outcome });
        else if (answer.kind === 'refused') result.refused.push({ jobId, reason: answer.reason });
        else if (answer.kind === 'contradicts-settlement') result.contradicted.push(jobId);
      } catch { result.failed.push(jobId); }
    }
    return { outcome: result, read };
  };

  return { async run() {
    if (running) return { kind: 'busy' };
    running = true;
    const controller = new AbortController();
    let timer: { cancel(): void } | undefined;
    try {
      const timeout = new Promise<'timeout'>(resolve => { timer = deps.after(AEEP_PR_REPAIR_RUN_TIMEOUT_MS, () => resolve('timeout')); });
      const ran = await Promise.race([sweep(controller.signal), timeout]);
      if (ran === 'timeout') { controller.abort(); deps.logger.warn({}, 'AEEP settlement sweep timed out; the holds it had not read stay in place'); return { kind: 'timeout' }; }
      const { outcome, read } = ran;
      if (outcome.kind === 'ledger-unreadable') deps.logger.warn({}, 'AEEP settlement sweep could not read the ledger, so it settled nothing this run');
      if (outcome.kind === 'swept') {
        if (outcome.failed.length > 0) deps.logger.warn({ failed: outcome.failed }, 'AEEP settlement sweep could not write some settlements; those holds stay in place');
        const noEvidence = outcome.refused.filter(r => r.reason === 'no-evidence').length;
        if (read > 0 && noEvidence === read)
          deps.logger.warn({ read, repository: deps.settlement.repository }, AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING);
        if (outcome.deferred > 0) deps.logger.warn({ deferred: outcome.deferred, maxPerRun: max }, 'AEEP settlement sweep left some held keys for later runs, least recently read first');
        if (outcome.settled.length > 0) deps.logger.info?.({ settled: outcome.settled }, 'AEEP settlement sweep settled reassignment holds from the code host');
      }
      return outcome;
    } finally { timer?.cancel(); running = false; }
  } };
}
