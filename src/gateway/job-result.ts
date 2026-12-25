import type { FinalJobState } from '../ledger/job-ledger';

const MAX_PARTS = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** A ticket outcome that delivered something; a ticket sent straight to the pipeline returns this without a dispatch wrapper. */
function deliveredLine(outcome: Record<string, unknown>): string | undefined {
  const pullRequest = text(outcome.pullRequest);
  const branch = text(outcome.branch);
  if (outcome.status === 'pr_created' && pullRequest !== undefined) return `pull request ${pullRequest}`;
  if (outcome.status === 'branch_pushed' && branch !== undefined) return `branch ${branch} pushed (no pull request provider)`;
  if (outcome.status === 'no_changes') return 'no changes were needed';
  return undefined;
}

const AWAITING_LEAD = 'waiting for a person to review the plan at gate ';

const RESUMING_LEAD = 'plan approved at gate ';

/** The ledger result line of a ticket whose confirmed plan is being carried on by its resume job. */
export function resumingResultLine(gateId: string): string {
  return `${RESUMING_LEAD}${gateId}; the run is going on as job plan-resume:${gateId}`;
}

const REVISING_LEAD = 'plan changes requested at gate ';

/** The ledger result line of a ticket whose plan a person sent back for changes; the planner runs again. */
export function revisingResultLine(gateId: string): string {
  return `${REVISING_LEAD}${gateId}; re-planning as job plan-resume:${gateId}`;
}

/** A plan resumed or re-planned after a person answered its gate: still in progress, so it is not shown as done. */
export function isPlanInProgressJob(job: { state: string; result?: string | undefined; source?: string }): boolean {
  if (job.state !== 'done' || job.result === undefined || job.source === PLAN_RESUME_SOURCE) return false;
  return (job.result.startsWith(RESUMING_LEAD) && job.result.includes('; the run is going on as job plan-resume:')) || (job.result.startsWith(REVISING_LEAD) && job.result.includes('; re-planning as job plan-resume:'));
}

/** A ticket row whose plan waits at its gate, is being resumed or is being re-planned: not finished yet, so metrics leave it out. */
export function isPlanPendingJob(job: { state: string; result?: string | undefined; source?: string }): boolean {
  return isAwaitingReviewJob(job) || isPlanInProgressJob(job);
}

/** The ledger result line of a ticket whose plan waits at gate `gateId`. */
export function awaitingResultLine(gateId: string): string {
  return `${AWAITING_LEAD}${gateId}`;
}

/** The plan waits at a gate: the job is done for now, and the line names the gate a person must answer (ADR 0130). */
function awaitingLine(outcome: Record<string, unknown>): string | undefined {
  const gateId = text(outcome.gateId);
  return outcome.status === 'awaiting_review' && gateId !== undefined ? awaitingResultLine(gateId) : undefined;
}

/** One finished run as one plain line, or nothing when the run produced nothing a person could follow. */
function lineFor(run: unknown): string | undefined {
  if (!isRecord(run)) return undefined;
  const status = text(run.status);
  const outputs = isRecord(run.outputs) ? run.outputs : {};
  if (status === 'completed') return isRecord(outputs.dispatch) ? deliveredLine(outputs.dispatch) : undefined;
  const delivered = deliveredLine(run) ?? awaitingLine(run);
  if (delivered !== undefined) return delivered;
  if (status === 'quarantined' || status === 'blocked') {
    const fault = isRecord(run.fault) ? text(run.fault.code) : undefined;
    const reason = text(run.reason)?.split('\n')[0];
    const kept = text(run.preserved) ?? text(run.branch);
    const parts = [`held${fault === undefined ? '' : ` (${fault})`}`, reason, kept === undefined ? undefined : `kept on ${kept}`];
    return parts.filter((part): part is string => part !== undefined).join(': ').replace(': kept on', '; kept on');
  }
  return undefined;
}

const CHANGE_LINE = /^(pull request \S|branch \S+ pushed)/;

/** True when a stored result line names a pull request or a pushed branch; "no changes" and holds are not a change. */
export function deliversChange(result: string | undefined): boolean {
  return result !== undefined && result.split(' | ').some((part) => CHANGE_LINE.test(part));
}

/** True when a stored result line says the job's plan waits at a gate; such a job is neither delivered nor finished. */
export function isAwaitingReviewJob(job: { state: string; result?: string | undefined; source?: string }): boolean {
  return job.state === 'done' && job.source !== PLAN_RESUME_SOURCE && job.result !== undefined && job.result.split(' | ').some((part) => part.startsWith(AWAITING_LEAD));
}

/** The ledger source of a confirmed plan's resume job (ADR 0130); its result is copied onto the ticket's own row. */
export const PLAN_RESUME_SOURCE = 'plan-resume';

/**
 * The one definition of delivered, for the Dashboard and the metrics summary: done, with a pull request or a pushed
 * branch. A plan resume job is left out, because the ticket's own row carries the same delivery.
 */
export function isDeliveredJob(job: { state: string; result?: string | undefined; source?: string }): boolean {
  return job.state === 'done' && job.source !== PLAN_RESUME_SOURCE && deliversChange(job.result);
}

/**
 * A run that ends held (quarantined or blocked) is kept apart from a clean finish, so the ledger shows it. A plan
 * waiting at its gate finishes as `done`: the job is over, and the confirm starts a job of its own. A dispatch
 * outcome holds its runs in `results`.
 */
export function finalStateOf(result: unknown): FinalJobState {
  const runs = isRecord(result) && Array.isArray(result.results) ? result.results : [result];
  const isHeld = runs.some((run) => isRecord(run) && (run.status === 'quarantined' || run.status === 'blocked'));
  return isHeld ? 'quarantined' : 'done';
}

/** What to store in the ledger for a finished job. A dispatch outcome holds its runs in `results`. */
export function resultOf(outcome: unknown): string | undefined {
  const runs = isRecord(outcome) && Array.isArray(outcome.results) ? outcome.results : [outcome];
  const lines = runs.map(lineFor).filter((line): line is string => line !== undefined).slice(0, MAX_PARTS);
  return lines.length === 0 ? undefined : lines.join(' | ');
}

/** The first line of every write-back comment; intake uses it to drop the tracker's echo of the factory's own comment. */
export const WRITE_BACK_LEAD = 'Update from the software factory:';

const HELD_NEXT_STEP = 'A person on the team will look at it.';

/** A run paused at a human gate is not finished, so it gets no comment; a ticket that bypassed routing reports the pause as blocked. */
function isGatePause(run: Record<string, unknown>): boolean {
  return run.status === 'paused' || run.status === 'awaiting_review' || (run.status === 'blocked' && text(run.reason)?.startsWith('paused at gate ') === true);
}

/**
 * One run as a short comment for the person who filed the ticket. A held run gives the kept branch and a fixed sentence:
 * its reason can quote check or agent output, and its fault action is written for the operator, not the reporter.
 */
function writeBackLineFor(run: unknown): string | undefined {
  if (!isRecord(run) || isGatePause(run)) return undefined;
  const outputs = isRecord(run.outputs) ? run.outputs : {};
  const delivered = run.status === 'completed' ? (isRecord(outputs.dispatch) ? deliveredLine(outputs.dispatch) : undefined) : deliveredLine(run);
  if (delivered !== undefined) return `Result: ${delivered}.`;
  if (run.status !== 'quarantined' && run.status !== 'blocked') return undefined;
  const kept = text(run.preserved) ?? text(run.branch);
  const held = kept === undefined ? 'Result: held for a person to look at.' : `Result: held for a person to look at; the work is kept on branch ${kept}.`;
  return `${held} ${HELD_NEXT_STEP}`;
}

/** The comment the factory posts on the ticket a job came from, or nothing when the job produced no result a person could follow. */
export function writeBackText(outcome: unknown): string | undefined {
  const runs = isRecord(outcome) && Array.isArray(outcome.results) ? outcome.results : [outcome];
  const lines = runs.map(writeBackLineFor).filter((line): line is string => line !== undefined).slice(0, MAX_PARTS);
  return lines.length === 0 ? undefined : [WRITE_BACK_LEAD, ...lines].join('\n\n');
}
