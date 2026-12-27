import { createHash } from 'node:crypto';
import type { ImproveData, ImproveResult, ModelStepResult } from '../cli/commands/improve';
import { CLI } from '../cli/types';
import { startPurgeTimer } from '../lib/purge-timer';
import type { SqliteJobLedger as JobLedgerReader } from '../ledger/job-ledger';
import type { Logger } from '../logging/logger';
import type { Notification, NotifyPort } from '../ports/notify';
import { personaBranchPrefix } from './persona-proposals';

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
  /**
   * The report; its `modelStep`, when present, runs after the notice is sent. `stillIdle` is for a report whose model
   * step runs before its pull request (IMPROVE_CLASSIFY_OPEN_PR): it reads the queue again, and false means skip.
   */
  run: (openPr: boolean, stillIdle: () => boolean) => Promise<ImproveResult>;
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
    const group = data.proposal.repeated.find((item) => item.code === change.cause);
    const byModel = group?.runs.filter((run) => run.labelledBy === 'model').length ?? 0;
    const marked = byModel === 0 ? '' : ` (${byModel} of the runs labelled by the model, not by the fixed rules)`;
    return `- ${change.label} (${change.field}): ${change.plain}, because ${change.cause} repeated on ${group?.tickets ?? 0} tickets${marked}.`;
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

/** Only factory-made values: the lesson id and the pull request reference. */
function personaNotice(opened: { lessonId: string; pullRequest: string }): Notification {
  return {
    level: 'action_needed',
    channel: IMPROVE_CHANNEL,
    subject: `Factory improvement proposed: lesson ${opened.lessonId} for an agent's instructions`,
    body: [`The improvement report opened pull request ${opened.pullRequest} for review. It adds one fixed, approved lesson line (${opened.lessonId}) to one persona file and is never merged by the factory.`, `Read the report: ${REPORT_COMMAND}`].join('\n'),
    correlationId: `factory-improve:persona:${opened.lessonId}`,
  };
}

/**
 * One plain sentence per proposal branch that holds a persona lesson back, once per branch however many lessons it
 * holds. `declined` is the lesson's own branch, and the factory checked it has no open pull request: a person closed
 * it, or opening the pull request failed after the push. `on-remote` is either the lesson's own branch whose pull
 * request the factory could not check (no code host, or the lookup failed), or another lesson's proposal branch for
 * the same persona. Neither was checked and either may be waiting for review, so their sentences give no delete advice.
 */
function personaBranchesToCheck(data: ImproveData): string[] {
  const byBranch = new Map<string, { persona: string; declinedFor: string[]; ownUnchecked: string[]; heldByOther: string[] }>();
  for (const item of data.personaProposals ?? []) {
    if (item.status !== 'declined' && item.status !== 'on-remote') continue;
    for (const branch of item.branches ?? []) {
      const entry = byBranch.get(branch) ?? { persona: item.persona, declinedFor: [], ownUnchecked: [], heldByOther: [] };
      if (item.status === 'declined') entry.declinedFor.push(item.lessonId);
      else if (branch === `${personaBranchPrefix(item.persona)}${item.lessonId}`) entry.ownUnchecked.push(item.lessonId);
      else entry.heldByOther.push(item.lessonId);
      byBranch.set(branch, entry);
    }
  }
  const lessons = (ids: readonly string[]) => `${ids.length === 1 ? 'lesson' : 'lessons'} ${ids.join(' and ')}`;
  const wait = (ids: readonly string[]) => `${lessons(ids)} ${ids.length === 1 ? 'waits' : 'wait'} until it is merged, closed or deleted`;
  return [...byBranch.entries()].map(([branch, entry]) => {
    if (entry.declinedFor.length > 0) {
      const held = [...entry.declinedFor, ...entry.ownUnchecked, ...entry.heldByOther];
      return `branch ${branch} is waiting to be checked: it holds back ${lessons(held)}, and it has no open pull request (a person closed it, or opening the pull request failed after the push). Delete it to allow ${held.length === 1 ? 'the lesson' : 'them'} again, or keep it to keep ${held.length === 1 ? 'the lesson' : 'them'} out`;
    }
    if (entry.ownUnchecked.length === 0) return `branch ${branch}, another proposal for the ${entry.persona} persona, is on the remote; ${wait(entry.heldByOther)}`;
    const own = `branch ${branch}, the proposal branch of ${lessons(entry.ownUnchecked)}, is on the remote, and the factory could not check whether it has an open pull request`;
    if (entry.heldByOther.length === 0) return `${own}; ${wait(entry.ownUnchecked)}`;
    return `${own}; for ${lessons(entry.heldByOther)} it is another proposal for the ${entry.persona} persona; ${wait([...entry.ownUnchecked, ...entry.heldByOther])}`;
  });
}

/** Only factory-made values: the rule id and the pull request reference. */
function workflowNotice(opened: { rule: string; pullRequest: string }): Notification {
  return {
    level: 'action_needed',
    channel: IMPROVE_CHANNEL,
    subject: `Factory improvement proposed: workflow rule ${opened.rule} in factory.json`,
    body: [`The improvement report opened pull request ${opened.pullRequest} for review. It changes one workflows field in factory.json, by a fixed rule that only adds care, and is never merged by the factory.`, `Read the report: ${REPORT_COMMAND}`].join('\n'),
    correlationId: `factory-improve:workflow:${opened.rule}`,
  };
}

/**
 * One run of the report. With `openPr` it first checks that no ticket or scan is queued or running, and skips the tick
 * when one is (ADR 0135, Amendment 2); a report whose model step runs first checks again after it (Amendment 4). It logs a one-line summary, and sends one notice for each new proposal: a proposal already
 * announced, or already waiting in an open pull request, is not sent again. A run still going when the next tick
 * comes is not overlapped. `idle` resolves when no run is going, so shutdown can wait for one to finish its clean-up.
 */
export function createImproveTick(settings: ImproveTimerSettings, deps: ImproveTimerDeps): { tick: () => Promise<void>; idle: () => Promise<void>; halt: () => void } {
  let running: Promise<void> | undefined;
  let lastAnnounced: string | undefined;
  /**
   * Persona and workflow notices not delivered yet, by pull request. A later run finds that pull request already proposed and would
   * not announce it, so a notice is kept until the notify adapter takes it. Kept in the process only (ADR 0147, step 4).
   */
  const pendingPersona = new Map<string, Notification>();
  const sendPending = async (): Promise<void> => {
    for (const [pullRequest, pending] of pendingPersona) {
      try {
        if ((await deps.notify.send(pending)).delivered) pendingPersona.delete(pullRequest);
        else deps.logger.warn({ pullRequest }, 'timed improvement notice not delivered; kept to send again at the next tick');
      } catch (error) {
        deps.logger.warn({ pullRequest, reason: error instanceof Error ? error.message : 'unknown' }, 'timed improvement notice not sent; kept to send again at the next tick');
      }
    }
  };
  let halted = false;
  // A model step before the pull request can outlast the shutdown wait, so a stopping gateway opens no worktree after it.
  const stillIdle = (): boolean => {
    if (!halted) return queueIsIdle(deps);
    deps.logger.info('timed improvement report skipped before the pull request: the gateway is shutting down');
    return false;
  };
  const runOnce = async (): Promise<void> => {
    await sendPending();
    if (settings.openPr && !queueIsIdle(deps)) return;
    const result = await deps.run(settings.openPr, stillIdle);
    if (result.skipped === 'busy') {
      if (result.modelStep !== undefined) logModelStep(await result.modelStep(), deps.logger);
      return;
    }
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
      ...(data.personaPullRequest === undefined ? {} : { personaPullRequest: data.personaPullRequest }),
      ...(data.workflowPullRequest === undefined ? {} : { workflowPullRequest: data.workflowPullRequest }),
      // A dry run's workflow changes, as `changes` reports the rule table's: the rule and its outcome only.
      ...(data.workflowProposals === undefined ? {} : { workflowChanges: data.workflowProposals.map((item) => `${item.rule} ${item.status}`) }),
      // The persona dry run the same way, so a lesson held back tick after tick shows in the log and does not look routine.
      ...(data.personaProposals === undefined ? {} : { personaChanges: data.personaProposals.map((item) => `${item.lessonId} ${item.status}`) }),
      ...(personaBranchesToCheck(data).length === 0 ? {} : { personaBranchesToCheck: personaBranchesToCheck(data) }),
    };
    if (data.cleanupWarnings !== undefined) deps.logger.warn({ warnings: data.cleanupWarnings }, 'timed improvement report: a pull request opened but its worktree was left behind');
    // Each pull request is announced on its own: a problem on one path never silences a pull request the other opened.
    if (data.personaPullRequest !== undefined && !data.personaPullRequest.alreadyProposed) pendingPersona.set(data.personaPullRequest.pullRequest, personaNotice(data.personaPullRequest));
    if (data.workflowPullRequest !== undefined && !data.workflowPullRequest.alreadyProposed) pendingPersona.set(data.workflowPullRequest.pullRequest, workflowNotice(data.workflowPullRequest));
    await sendPending();
    if (result.problems.length > 0) {
      deps.logger.warn({ ...summary, problems: result.problems.map((problem) => problem.message) }, 'timed improvement report found problems');
      if (data.pullRequest === undefined || data.alreadyProposed === true) return;
    } else deps.logger.info(summary, 'timed improvement report ran');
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
    halt: () => {
      halted = true;
    },
  };
}

/**
 * Runs the report every `hours` hours inside the gateway; 0 starts nothing. The first run is one interval after start.
 * The timer is unref'd and a failed run is logged at warn, never thrown (`startPurgeTimer`). `stop` ends the timer and
 * resolves once a run in progress has finished, so a pull request's worktree is removed before the process exits.
 */
export function startImproveTimer(settings: ImproveTimerSettings, deps: ImproveTimerDeps): { stop: () => Promise<void> } {
  const { tick, idle, halt } = createImproveTick(settings, deps);
  const stopTimer = startPurgeTimer(settings.hours, tick, deps.logger, 'timed improvement report failed');
  return {
    stop: () => {
      stopTimer();
      halt();
      return idle();
    },
  };
}
