import { createHash } from 'node:crypto';
import type { ImproveData, ImproveResult, ModelStepResult } from '../cli/commands/improve';
import { CLI } from '../cli/types';
import { startPurgeTimer } from '../lib/purge-timer';
import type { SqliteJobLedger as JobLedgerReader } from '../ledger/job-ledger';
import type { Logger } from '../logging/logger';
import type { Notification, NotifyPort } from '../ports/notify';

export const IMPROVE_CHANNEL = 'factory-improve';
const REPORT_COMMAND = `${CLI} improve propose`;

export interface ImproveTimerSettings {
  hours: number;
  /** Open the pull request, as `--open-pr` does; otherwise a new proposal only sends a notice. */
  openPr: boolean;
}

/** What else is using the factory's repository right now. Every count is a number of jobs; zero everywhere means idle. */
export interface WorkInProgress {
  /** Tickets this gateway holds in its queue, waiting or running. */
  queued: number;
  /** Rows in the job ledger still `queued` or `running` (claimed), from any process that shares the database; 0 when the ledger is off. */
  ledgerOpen: number;
  /** True while a gap scan runs; the agent scanner works in the same repository. */
  scanRunning: boolean;
}

export interface ImproveTimerDeps {
  /** The report; its `modelStep`, when present, runs after the notice is sent. */
  run: (openPr: boolean) => Promise<ImproveResult>;
  notify: NotifyPort;
  logger: Logger;
  /** Read before a run that opens a pull request. It may throw when the state cannot be read; the run is then skipped. */
  workInProgress: () => WorkInProgress;
}

/** Jobs the ledger still holds as `queued` or `running`; 0 when the ledger is off. A failed read throws, so the caller skips. */
export function openLedgerJobs(ledger: Pick<JobLedgerReader, 'list'> | undefined): number {
  if (ledger === undefined) return 0;
  const { counts } = ledger.list({ limit: 0 });
  return counts.queued + counts.running;
}

function isIdle(work: WorkInProgress): boolean {
  return work.queued === 0 && work.ledgerOpen === 0 && !work.scanRunning;
}

/**
 * The open-PR path makes a git worktree and fetches in the repository that tickets work in, so it runs only when
 * nothing else does. It never fails open: a state it cannot read counts as busy. True means go ahead.
 */
function queueIsIdle(deps: ImproveTimerDeps): boolean {
  let work: WorkInProgress;
  try {
    work = deps.workInProgress();
  } catch (error) {
    deps.logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'timed improvement report skipped: could not read whether tickets are queued or running; trying again next tick');
    return false;
  }
  if (isIdle(work)) return true;
  deps.logger.info({ ...work }, 'timed improvement report skipped: tickets or a scan are queued or running; trying again next tick');
  return false;
}

/**
 * Where a person sees the timer's model suggestions: one info line with counts per known fault code. Only
 * factory-made values; never the run text or the model's reply. Nothing extra when there is no suggestion.
 */
function logModelStep(step: ModelStepResult, logger: Logger): void {
  if (step.note !== undefined) logger.info({ note: step.note }, 'timed improvement report model step skipped');
  const classification = step.classification;
  if (classification === undefined || classification.groups.length === 0) return;
  const suggested = Object.fromEntries(classification.groups.map((group) => [group.code, { runs: group.runs.length, tickets: group.tickets }]));
  logger.info({ sent: classification.sent, unclassified: classification.unclassified, left: classification.left, suggested }, 'timed improvement report model suggestions');
}

/** The same changes always give the same key, so a proposal that is still waiting is not announced again on every tick. */
function proposalKey(data: ImproveData): string {
  return data.proposal.changes.map((change) => `${change.field}=${change.to}`).join(',');
}

/** Only factory-made values (setting names, numbers, fault codes, the pull request reference), as in the pull request body (ADR 0135). */
function notice(data: ImproveData, key: string): Notification {
  const changes = data.proposal.changes.map((change) => {
    const tickets = data.proposal.repeated.find((group) => group.code === change.cause)?.tickets ?? 0;
    return `- ${change.label} (${change.field}): ${change.plain}, because ${change.cause} repeated on ${tickets} tickets.`;
  });
  const next =
    data.pullRequest === undefined
      ? [`Read the report: ${REPORT_COMMAND}`, `Open it as a pull request: ${REPORT_COMMAND} --open-pr`]
      : [`Opened pull request ${data.pullRequest} for review. It changes only the definition file and is never merged by the factory.`];
  return {
    level: 'action_needed',
    channel: IMPROVE_CHANNEL,
    subject: `Factory improvement proposed: ${data.proposal.changes.map((change) => `${change.label} ${change.plain}`).join(', ')}`,
    body: [`The improvement report for the last ${data.window.days} days found a cause that repeated and a change for it:`, ...changes, '', ...next].join('\n'),
    correlationId: `factory-improve:${createHash('sha256').update(key).digest('hex').slice(0, 12)}`,
  };
}

/**
 * One run of the report. With `openPr` it first checks that no ticket or scan is queued or running, and skips the tick
 * when one is (ADR 0135, Amendment 2). It logs a one-line summary, and sends one notice for each new proposal: a proposal already
 * announced, or already waiting in an open pull request, is not sent again. A run still going when the next tick
 * comes is not overlapped. `idle` resolves when no run is going, so shutdown can wait for one to finish its clean-up.
 */
export function createImproveTick(settings: ImproveTimerSettings, deps: ImproveTimerDeps): { tick: () => Promise<void>; idle: () => Promise<void> } {
  let running: Promise<void> | undefined;
  let lastAnnounced: string | undefined;
  const runOnce = async (): Promise<void> => {
    if (settings.openPr && !queueIsIdle(deps)) return;
    const result = await deps.run(settings.openPr);
    await report(result);
    // After the notice: the step can take minutes, and a shutdown in that time must not lose the notice.
    if (result.modelStep !== undefined) logModelStep(await result.modelStep(), deps.logger);
  };
  const report = async (result: ImproveResult): Promise<void> => {
    const { data } = result;
    const summary = {
      runsRead: data.runsRead,
      repeated: data.proposal.repeated.map((group) => group.code),
      changes: data.proposal.changes.map((change) => change.field),
      ...(data.pullRequest === undefined ? {} : { pullRequest: data.pullRequest, alreadyProposed: data.alreadyProposed === true }),
    };
    if (result.problems.length > 0) {
      deps.logger.warn({ ...summary, problems: result.problems.map((problem) => problem.message) }, 'timed improvement report found problems');
      return;
    }
    deps.logger.info(summary, 'timed improvement report ran');
    const key = proposalKey(data);
    if (key === '') lastAnnounced = undefined;
    if (key === '' || key === lastAnnounced || data.alreadyProposed === true) return;
    await deps.notify.send(notice(data, key));
    lastAnnounced = key;
  };
  return {
    tick: () => {
      if (running !== undefined) {
        deps.logger.info('timed improvement report skipped: the last one is still running');
        return Promise.resolve();
      }
      running = runOnce().finally(() => {
        running = undefined;
      });
      return running;
    },
    idle: () => running?.catch(() => undefined) ?? Promise.resolve(),
  };
}

/**
 * Runs the report every `hours` hours inside the gateway; 0 starts nothing. The first run is one interval after start.
 * The timer is unref'd and a failed run is logged at warn, never thrown (`startPurgeTimer`). `stop` ends the timer and
 * resolves once a run in progress has finished, so a pull request's worktree is removed before the process exits.
 */
export function startImproveTimer(settings: ImproveTimerSettings, deps: ImproveTimerDeps): { stop: () => Promise<void> } {
  const { tick, idle } = createImproveTick(settings, deps);
  const stopTimer = startPurgeTimer(settings.hours, tick, deps.logger, 'timed improvement report failed');
  return {
    stop: () => {
      stopTimer();
      return idle();
    },
  };
}
