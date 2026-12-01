import { resultOf } from './job-result';
import { redactJobError, type FinalJobState, type JobLedgerPort, type JobRecordInput, type JobRow } from '../ledger/job-ledger';
import type { Logger } from '../logging/logger';
import type { QueuePort } from '../ports/queue';

export type Job = () => Promise<unknown>;

export type EnqueueResult = 'accepted' | 'duplicate' | 'closed';

export interface JobQueueOptions {
  /** Unset keeps jobs in memory only, as before: a restart loses what was queued. */
  ledger?: JobLedgerPort;
  /**
   * Unset keeps today's behaviour. Set this to let a container host (Azure Container Apps' KEDA azure-queue
   * scale rule) see when there is work: a message goes on the scale queue the moment a job is pending, and
   * comes off once that job is finished, so the host never scales a replica down while work remains.
   */
  scaleSignal?: QueuePort;
}

/** Rebuilds a job from its stored, redacted payload after a restart; undefined means it cannot be rebuilt. */
export type JobRebuilder = (row: JobRow) => Job | undefined;

interface Pending {
  key: string;
  job: Job;
  ledgerId?: string;
}

/** A run that ends held (quarantined or blocked) is kept apart from a clean finish, so the ledger shows it. A dispatch outcome holds its runs in `results`. */
function finalStateOf(result: unknown): FinalJobState {
  const runs = typeof result === 'object' && result !== null && 'results' in result && Array.isArray(result.results) ? result.results : [result];
  const isHeld = runs.some((run) => typeof run === 'object' && run !== null && 'status' in run && (run.status === 'quarantined' || run.status === 'blocked'));
  return isHeld ? 'quarantined' : 'done';
}

function errorReason(error: unknown): string {
  return redactJobError(error instanceof Error ? error.message : 'unknown');
}

/**
 * Runs one ticket at a time. Tickets share one repository and one SQLite file, and agent runs are
 * expensive, so serial work keeps cost and locking predictable. Scale out with more replicas instead.
 */
export class JobQueue {
  private readonly pending: Pending[] = [];
  private readonly keys = new Set<string>();
  private readonly ledger: JobLedgerPort | undefined;
  private readonly scaleSignal: QueuePort | undefined;
  private readonly scaleMessageIds = new Map<string, string>();
  private running: Promise<void> | undefined;
  private closed = false;
  private pausedBy: string | undefined;

  constructor(
    private readonly logger: Logger,
    options: JobQueueOptions = {},
  ) {
    this.ledger = options.ledger;
    this.scaleSignal = options.scaleSignal;
  }

  get size(): number {
    return this.keys.size;
  }

  /** Who paused the queue, or undefined when it runs. Memory only: a restart starts unpaused. */
  get paused(): string | undefined {
    return this.pausedBy;
  }

  /** New jobs are still accepted and recorded; none starts until resume(). The job already running finishes. */
  pause(who: string): void {
    this.pausedBy ??= who;
  }

  resume(): void {
    if (this.pausedBy === undefined) return;
    this.pausedBy = undefined;
    if (this.pending.length > 0) this.running ??= this.drain();
  }

  /**
   * With a ledger and a record, the row is written before this returns, so `accepted` means "persisted". A failed
   * write returns `closed`: the caller answers 503 and the sender retries, rather than getting a 202 for a job
   * that would not survive a restart.
   */
  enqueue(key: string, job: Job, record?: JobRecordInput): EnqueueResult {
    if (this.closed) return 'closed';
    if (this.keys.has(key)) return 'duplicate';
    let ledgerId: string | undefined;
    if (this.ledger && record) {
      try {
        ledgerId = this.ledger.record(key, record);
      } catch (error) {
        this.logger.error({ ticketId: key, reason: errorReason(error) }, 'job ledger write failed; refusing the job');
        return 'closed';
      }
    }
    this.push(ledgerId === undefined ? { key, job } : { key, job, ledgerId });
    return 'accepted';
  }

  /**
   * Call once at startup, before the server listens. Every job left `queued` or `running` is logged and queued
   * again once; the claim step stops any row from running twice. Returns how many were queued again.
   */
  recover(rebuild: JobRebuilder): number {
    if (!this.ledger) return 0;
    const { requeued, abandoned } = this.ledger.recover();
    for (const row of abandoned) this.logger.warn({ jobId: row.id, ticketId: row.key, source: row.source, attempts: row.attempts }, 'job interrupted twice; quarantined for a human');
    let count = 0;
    for (const row of requeued) {
      this.logger.warn({ jobId: row.id, ticketId: row.key, source: row.source, leftIn: row.leftIn, attempts: row.attempts, summary: row.summary }, 'job found unfinished at startup; queueing it again');
      const job = rebuild(row);
      if (job === undefined) {
        this.ledger.finish(row.id, 'failed', 'could not rebuild the job from the ledger');
        continue;
      }
      if (this.keys.has(row.key)) {
        this.ledger.finish(row.id, 'done', 'superseded by a queued job with the same key');
        continue;
      }
      this.push({ key: row.key, job, ledgerId: row.id });
      count += 1;
    }
    return count;
  }

  private push(entry: Pending): void {
    this.keys.add(entry.key);
    this.pending.push(entry);
    if (this.scaleSignal) void this.markBusy(entry.key);
    if (this.pausedBy === undefined) this.running ??= this.drain();
  }

  /** Fire-and-forget: a scale signal that fails to send never blocks or fails the ticket, it only means a replica that is already warm stays warm on its own. */
  private async markBusy(key: string): Promise<void> {
    try {
      this.scaleMessageIds.set(key, await this.scaleSignal!.send(key));
    } catch (error) {
      this.logger.warn({ ticketId: key, reason: errorReason(error) }, 'scale signal send failed; continuing without it');
    }
  }

  private async markIdle(key: string): Promise<void> {
    const messageId = this.scaleMessageIds.get(key);
    if (messageId === undefined) return;
    this.scaleMessageIds.delete(key);
    try {
      await this.scaleSignal!.delete(messageId);
    } catch (error) {
      this.logger.warn({ ticketId: key, reason: errorReason(error) }, 'scale signal delete failed; it will expire on its own');
    }
  }

  private async drain(): Promise<void> {
    for (let next = this.takeNext(); next; next = this.takeNext()) {
      try {
        await this.runOne(next);
      } finally {
        this.keys.delete(next.key);
      }
    }
    this.running = undefined;
  }

  private takeNext(): Pending | undefined {
    return this.pausedBy === undefined ? this.pending.shift() : undefined;
  }

  private async runOne({ key, job, ledgerId }: Pending): Promise<void> {
    try {
      if (ledgerId !== undefined && !this.claim(ledgerId, key)) return;
      try {
        const result = await job();
        if (ledgerId !== undefined) this.ledger?.finish(ledgerId, finalStateOf(result), undefined, resultOf(result));
      } catch (error) {
        this.logger.error({ ticketId: key, errorName: error instanceof Error ? error.name : 'unknown', reason: errorReason(error) }, 'ticket processing failed');
        if (ledgerId !== undefined) this.ledger?.finish(ledgerId, 'failed', errorReason(error));
      }
    } finally {
      if (this.scaleSignal) await this.markIdle(key);
    }
  }

  /** A ledger error here skips the job rather than running it unrecorded; the row stays queued for the next start. */
  private claim(ledgerId: string, key: string): boolean {
    try {
      if (this.ledger?.claim(ledgerId)) return true;
      this.logger.warn({ jobId: ledgerId, ticketId: key }, 'job already claimed; skipping');
    } catch (error) {
      this.logger.error({ jobId: ledgerId, ticketId: key, reason: errorReason(error) }, 'job ledger claim failed; skipping');
    }
    return false;
  }

  /** Resolves once every queued job has run; used by tests and by callers that need a drained queue. */
  whenIdle(): Promise<void> {
    return this.running ?? Promise.resolve();
  }

  /**
   * Stops new work and waits for the current job. Queued jobs leave memory; without a ledger the webhook must be
   * redelivered, with one they stay `queued` and recover() picks them up on the next start.
   */
  async close(timeoutMs: number): Promise<boolean> {
    this.closed = true;
    const dropped = this.pending.splice(0);
    for (const { key } of dropped) {
      this.keys.delete(key);
      if (this.scaleSignal) void this.markIdle(key);
    }
    const keptInLedger = dropped.filter((entry) => entry.ledgerId !== undefined).length;
    if (dropped.length > 0) this.logger.warn({ dropped: dropped.length, keptInLedger }, 'dropping queued tickets on shutdown');
    if (!this.running) return true;
    const timedOut = new Promise<false>((resolve) => setTimeout(() => resolve(false), timeoutMs).unref());
    return Promise.race([this.running.then(() => true as const), timedOut]);
  }
}
