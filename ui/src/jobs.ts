export const JOB_STATES = ['queued', 'running', 'done', 'failed', 'quarantined'] as const;
export type JobState = (typeof JOB_STATES)[number];

export interface JobSummary {
  id: string;
  key: string;
  source: string;
  summary: string;
  state: JobState;
  attempts: number;
  recoveries: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  result?: string;
  /** Set by the gateway: done with a pull request or a pushed branch (`isDeliveredJob`), the same rule as `/metrics/summary`. */
  delivered?: boolean;
  /** Set by the gateway when the ticket's plan waits at a gate (`isAwaitingReviewJob`): done for now, but not finished. */
  awaitingReview?: boolean;
  /** Set by the gateway while a person's answer at the plan gate is being carried on (`isPlanInProgressJob`): resuming or re-planning. */
  planInProgress?: boolean;
  /** Running jobs only: when the agent last printed or a call last finished. */
  lastOutputAt?: string;
  /** The steps of the job's newest run, when the gateway still holds its events. */
  trail?: JobTrail;
}

export const STEP_STATES = ['running', 'passed', 'failed', 'skipped', 'waiting'] as const;
export type StepState = (typeof STEP_STATES)[number];

export interface TrailReview {
  attempt: number;
  provider: string;
  approved: boolean;
  verdicts?: { reviewer: string; approved: boolean; findings: number }[];
}

export interface JobTrail {
  steps: { step: string; state: StepState; attempt?: number; maxAttempts?: number; reviews?: TrailReview[] }[];
  fault?: { code: string; action: string };
}

export interface JobsResponse {
  enabled: boolean;
  /** Who paused the queue; undefined while it runs. */
  pausedBy?: string;
  counts: Partial<Record<JobState, number>>;
  jobs: JobSummary[];
}

const STATE_SET: ReadonlySet<string> = new Set(JOB_STATES);

function isJob(value: unknown): value is JobSummary {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === 'string' && typeof record.key === 'string' && typeof record.summary === 'string' && typeof record.state === 'string' && STATE_SET.has(record.state) && typeof record.attempts === 'number';
}

const STEP_STATE_SET: ReadonlySet<string> = new Set(STEP_STATES);

function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A review of the wrong shape is left out; the other reviews and the step still show. */
function reviewOf(raw: unknown): TrailReview[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const record = raw as Record<string, unknown>;
  const attempt = positive(record.attempt);
  if (attempt === undefined || typeof record.provider !== 'string' || typeof record.approved !== 'boolean') return [];
  const verdicts = Array.isArray(record.verdicts)
    ? record.verdicts.flatMap((item: unknown) => {
        if (typeof item !== 'object' || item === null) return [];
        const verdict = item as Record<string, unknown>;
        return typeof verdict.reviewer === 'string' && typeof verdict.approved === 'boolean' && typeof verdict.findings === 'number' ? [{ reviewer: verdict.reviewer, approved: verdict.approved, findings: verdict.findings }] : [];
      })
    : [];
  return [{ attempt, provider: record.provider, approved: record.approved, ...(verdicts.length === 0 ? {} : { verdicts }) }];
}

/** "Try 2: rejected by verifier (2 findings)" — one plain line per review, newest last. */
export function reviewLine(review: TrailReview): string {
  if (review.verdicts === undefined) return `Try ${review.attempt}: ${review.approved ? 'approved' : 'rejected'} by the ${review.provider} gate`;
  const against = review.verdicts.filter((verdict) => !verdict.approved);
  if (against.length === 0) return `Try ${review.attempt}: approved by ${review.verdicts.map((verdict) => verdict.reviewer).join(', ')}`;
  const named = against.map((verdict) => `${verdict.reviewer} (${verdict.findings} ${verdict.findings === 1 ? 'finding' : 'findings'})`).join(', ');
  return `Try ${review.attempt}: rejected by ${named}`;
}

/** The review a person cares about first: the newest one on any step. */
export function latestReview(trail: JobTrail): TrailReview | undefined {
  return trail.steps.flatMap((step) => step.reviews ?? []).at(-1);
}

/** A trail of the wrong shape is dropped, never shown half-read. */
export function trailOf(value: unknown): JobTrail | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.steps)) return undefined;
  const steps: JobTrail['steps'] = [];
  for (const raw of record.steps) {
    if (typeof raw !== 'object' || raw === null) return undefined;
    const step = raw as Record<string, unknown>;
    if (typeof step.step !== 'string' || typeof step.state !== 'string' || !STEP_STATE_SET.has(step.state)) return undefined;
    const attempt = positive(step.attempt);
    const maxAttempts = positive(step.maxAttempts);
    const reviews = Array.isArray(step.reviews) ? step.reviews.flatMap(reviewOf) : [];
    steps.push({ step: step.step, state: step.state as StepState, ...(attempt === undefined ? {} : { attempt }), ...(maxAttempts === undefined ? {} : { maxAttempts }), ...(reviews.length === 0 ? {} : { reviews }) });
  }
  const fault = typeof record.fault === 'object' && record.fault !== null ? (record.fault as Record<string, unknown>) : undefined;
  const hasFault = fault !== undefined && typeof fault.code === 'string' && typeof fault.action === 'string';
  return { steps, ...(hasFault ? { fault: { code: String(fault.code), action: String(fault.action) } } : {}) };
}

/**
 * A run that ended by an error records no step failure, so its last step still reads running. On a finished job that
 * step stopped, and showing it as running would say work goes on when it does not.
 */
export function settledTrail(trail: JobTrail, state: JobState): JobTrail {
  if (state !== 'failed' && state !== 'quarantined') return trail;
  return { ...trail, steps: trail.steps.map((step) => (step.state === 'running' ? { ...step, state: 'failed' } : step)) };
}

/** "Try 2 of 3" for the step that may retry, the one a person waits on; nothing when no step retries. */
export function tryText(trail: JobTrail): string | undefined {
  const retrying = [...trail.steps].reverse().find((step) => (step.maxAttempts ?? 1) > 1 && step.attempt !== undefined);
  return retrying === undefined ? undefined : `Try ${retrying.attempt} of ${retrying.maxAttempts} (${retrying.step})`;
}

/** Keeps a good trail and drops a bad one, so the rest of the job still shows. */
function withReadTrail(job: JobSummary): JobSummary {
  const { trail: raw, ...rest } = job as JobSummary & { trail?: unknown };
  const trail = trailOf(raw);
  return trail === undefined ? rest : { ...rest, trail };
}

/** Reads the gateway answer defensively: a wrong shape gives an empty, disabled view, never a thrown error. */
export function jobsFromResponse(body: unknown): JobsResponse {
  const empty: JobsResponse = { enabled: false, counts: {}, jobs: [] };
  if (typeof body !== 'object' || body === null) return empty;
  const record = body as Record<string, unknown>;
  const counts: Partial<Record<JobState, number>> = {};
  if (typeof record.counts === 'object' && record.counts !== null) {
    for (const state of JOB_STATES) {
      const value = (record.counts as Record<string, unknown>)[state];
      if (typeof value === 'number' && Number.isFinite(value)) counts[state] = value;
    }
  }
  const pausedBy = typeof record.pausedBy === 'string' && record.pausedBy !== '' ? { pausedBy: record.pausedBy } : {};
  const jobs = Array.isArray(record.jobs) ? record.jobs.filter(isJob) : [];
  return { enabled: record.enabled === true, ...pausedBy, counts, jobs: jobs.map(withReadTrail) };
}

/** The banner text while the queue is paused; waiting jobs are the queued count. */
export function pausedLine(response: Pick<JobsResponse, 'pausedBy' | 'counts'>): string | undefined {
  if (response.pausedBy === undefined) return undefined;
  const waiting = response.counts.queued ?? 0;
  return `The queue is paused by ${response.pausedBy}. ${waiting} ${waiting === 1 ? 'ticket is' : 'tickets are'} waiting; none starts until it is resumed.`;
}

/** Seconds since a running job last showed progress, in words; a long silence is the first sign of a stuck agent. */
export function lastOutputText(job: Pick<JobSummary, 'state' | 'lastOutputAt'>, nowMs: number): string | undefined {
  if (job.state !== 'running' || job.lastOutputAt === undefined) return undefined;
  const then = Date.parse(job.lastOutputAt);
  if (Number.isNaN(then)) return undefined;
  const seconds = Math.max(0, Math.round((nowMs - then) / 1000));
  return seconds < 120 ? `Last output ${seconds} s ago` : `Last output ${Math.round(seconds / 60)} min ago`;
}

/** Sidebar line for the queue; nothing when the ledger is off, since then there is no queue to count. */
export function queueBadge(response: Pick<JobsResponse, 'enabled' | 'pausedBy' | 'counts'>): string | undefined {
  if (response.pausedBy !== undefined) return `Queue: paused by ${response.pausedBy}`;
  if (!response.enabled) return undefined;
  return `Queue: ${response.counts.queued ?? 0} waiting, ${response.counts.running ?? 0} running`;
}

/** Shell line to resume the queue; the gate token stays in the shell, never in the page. */
export const RESUME_FIX = 'curl -X POST -H "Authorization: Bearer $GATE_APPROVE_TOKEN" -H "x-gate-approver: <your-handle>" "$GATEWAY_URL/control/queue/resume"';

export const STATE_LABEL: Record<JobState, string> = {
  queued: 'Waiting',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  quarantined: 'Needs a person',
};

/** The state a person reads; a plan waiting at its gate is waiting on them, not done. */
export function jobStateLabel(job: Pick<JobSummary, 'state' | 'awaitingReview' | 'planInProgress'>): string {
  if (job.planInProgress === true) return 'In progress after plan review';
  return job.awaitingReview === true ? 'Waiting for plan review' : STATE_LABEL[job.state];
}

/** Done in the ledger but not finished for a person: the plan waits at its gate, or its follow-up job is running. */
function planNotFinished(job: Pick<JobSummary, 'awaitingReview' | 'planInProgress'>): boolean {
  return job.awaitingReview === true || job.planInProgress === true;
}

/** What a person can do about a job that is not going to finish by itself. Other states need nothing. */
export function nextStep(job: Pick<JobSummary, 'state' | 'recoveries' | 'awaitingReview'>): string | undefined {
  if (job.awaitingReview === true) return 'Its gate is listed under Waiting on you. Approve the plan, or edit it and confirm, with the gate calls in the Human gates guide (Docs). No code is written until then.';
  if (job.state === 'quarantined') return job.recoveries > 0 ? 'The run was cut off twice. Read the error, fix the cause, then send the ticket again.' : 'Read the error, fix the cause, then send the ticket again.';
  if (job.state === 'failed') return 'Read the error. Fix the cause and send the ticket again, or run: npm run factory -- resume --ticket <file>';
  return undefined;
}

const FINISHED_STATES: ReadonlySet<JobState> = new Set(['done', 'failed', 'quarantined']);

/** A job the gateway marked delivered: done with a pull request or a pushed branch. "No changes" and holds are not delivered. */
export function isDelivered(job: Pick<JobSummary, 'delivered'>): boolean {
  return job.delivered === true;
}

/** Which rows the table shows. Finished rows stay folded until asked for, unless a state tile or Delivered was picked. */
export function visibleJobs(jobs: readonly JobSummary[], view: { state?: JobState | undefined; delivered: boolean; showFinished: boolean }): { shown: JobSummary[]; hiddenFinished: number } {
  if (view.delivered) return { shown: jobs.filter(isDelivered), hiddenFinished: 0 };
  if (view.state !== undefined || view.showFinished) return { shown: [...jobs], hiddenFinished: 0 };
  const shown = jobs.filter((job) => !FINISHED_STATES.has(job.state) || planNotFinished(job));
  return { shown, hiddenFinished: jobs.length - shown.length };
}

/** "2 of 5 tickets delivered": how much of the work that finished left a result, over the rows the page holds. */
export function deliveredLine(jobs: readonly JobSummary[]): string | undefined {
  const finished = jobs.filter((job) => FINISHED_STATES.has(job.state) && !planNotFinished(job));
  if (finished.length === 0) return undefined;
  const delivered = finished.filter(isDelivered).length;
  return `${delivered} of ${finished.length} finished ${finished.length === 1 ? 'ticket' : 'tickets'} delivered`;
}

/** "5 min ago" style age, from two ISO dates. A bad date reads as "unknown". */
export function ageText(iso: string, nowMs: number): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return 'unknown';
  const seconds = Math.max(0, Math.round((nowMs - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
