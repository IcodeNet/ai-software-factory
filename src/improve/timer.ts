import { createHash } from 'node:crypto';
import type { ImproveData } from '../cli/commands/improve';
import { CLI, type CommandResult } from '../cli/types';
import { startPurgeTimer } from '../lib/purge-timer';
import type { Logger } from '../logging/logger';
import type { Notification, NotifyPort } from '../ports/notify';

export const IMPROVE_CHANNEL = 'factory-improve';
const REPORT_COMMAND = `${CLI} improve propose`;

export interface ImproveTimerSettings {
  hours: number;
  /** Open the pull request, as `--open-pr` does; otherwise a new proposal only sends a notice. */
  openPr: boolean;
}

export interface ImproveTimerDeps {
  run: (openPr: boolean) => Promise<CommandResult<ImproveData>>;
  notify: NotifyPort;
  logger: Logger;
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
 * One run of the report. It logs a one-line summary, and sends one notice for each new proposal: a proposal already
 * announced, or already waiting in an open pull request, is not sent again. A run still going when the next tick
 * comes is not overlapped. `idle` resolves when no run is going, so shutdown can wait for one to finish its clean-up.
 */
export function createImproveTick(settings: ImproveTimerSettings, deps: ImproveTimerDeps): { tick: () => Promise<void>; idle: () => Promise<void> } {
  let running: Promise<void> | undefined;
  let lastAnnounced: string | undefined;
  const runOnce = async (): Promise<void> => {
    const result = await deps.run(settings.openPr);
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
