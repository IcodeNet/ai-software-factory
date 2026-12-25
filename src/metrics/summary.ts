import { Decimal } from 'decimal.js';
import type { RunCostRow } from '../cost/sqlite-run-cost-store';
import { isDeliveredJob, isPlanPendingJob } from '../gateway/job-result';
import { JOB_STATES, type JobState, type WindowJob } from '../ledger/job-ledger';
import { RESUME_SOURCE } from '../ledger/resumed-run';
import { eventIdOf, type RunEvent } from '../ports/run-event';
import { runScoresSchema, type ScorerTally, tallyScores } from '../scorers/scorers';

export const DEFAULT_METRIC_DAYS = 30;
export const MAX_METRIC_DAYS = 365;
/** Bounds one summary's read of the event log; past it the newest events are kept and the run figures say they are partial. */
export const MAX_METRIC_EVENTS = 100_000;

export const STEERS_REASON = 'the job ledger is off (JOB_LEDGER_ENABLED), so steering notes are not stored';
/** How many of the costliest runs the summary lists. */
export const MOST_EXPENSIVE_RUNS = 5;
const PULL_REQUEST_LINK = /pull request (https?:\/\/\S+)/;

export interface MetricsInput {
  from: Date;
  to: Date;
  days: number;
  /** Jobs accepted in the window; undefined when the job ledger is off. */
  jobs: readonly WindowJob[] | undefined;
  /** Every event of each run that touched the window, oldest first. */
  events: readonly RunEvent[];
  /** True when the read hit MAX_METRIC_EVENTS; the oldest run in `events` may then be missing its start and is left out. */
  eventsTruncated: boolean;
  /** How many days the ledger and the event log keep finished rows (JOB_LEDGER_RETENTION_DAYS, EVENTS_RETENTION_DAYS). */
  retention?: { jobsDays?: number | undefined; eventsDays?: number | undefined };
  /** Run costs finished in the window; undefined when cost tracking is off. */
  costs: readonly RunCostRow[] | undefined;
  /** Gates a person answered in the window (a human entry in the gate audit); undefined when it was not read. */
  gatesAnswered?: number | undefined;
  /** Steering notes sent in the window, one entry per note; undefined when the job ledger is off. */
  steers?: ReadonlyArray<{ key: string }> | undefined;
}

export interface StepTime {
  workflow: string;
  step: string;
  medianMinutes: number;
  /** Nine in ten runs finished the step within this many minutes. */
  p90Minutes: number;
  runs: number;
}

export interface CostlyRun {
  runId: string;
  /** The job key: a ticket id, or a source's event id. */
  ticket: string;
  /** The work's title from the job ledger; null when the ledger is off or no longer holds the job. */
  title: string | null;
  amount: number;
  /** The pull request the job delivered, when its result line names one. */
  link: string | null;
}

export interface MetricsSummary {
  window: { from: string; to: string; days: number };
  /** Days of the window each source can still hold; less than `window.days` when retention purged the rest. */
  coverage: { jobsDays: number; runsDays: number; costDays: number };
  /** True when any figure was computed from part of the data: retention shorter than the window, or the event read cut short. */
  partial: boolean;
  jobs: { counts: Record<JobState, number>; finished: number; finishedTickets: number } | null;
  delivered: { count: number; share: number | null } | null;
  quarantined: number | null;
  heldAtGate: number;
  attempts: { finishedRuns: number; median: number | null; repairedShare: number | null };
  cycleTime: { medianMinutes: number | null; stepMedianMinutes: Record<string, number>; steps: StepTime[] };
  cost: { currency: string; total: number; runs: number; medianPerRun: number | null; medianPerDeliveredChange: number | null; estimatedShare: number; mostExpensive: CostlyRun[] } | null;
  /** Finished tickets (one per job key) and how many were delivered with no person stepping in; see ADR 0134. */
  autonomy: { finished: number; handsOff: number; rate: number | null } | null;
  /** How often a person stepped in, by kind; null when its source is off or not stored. */
  interventions: { gateDecisions: number | null; steers: number | null; quarantines: number | null; resumes: number | null; resends: number | null };
  /** Per run-level scorer (ADR 0138), how many finished runs it graded and passed; empty when no scorer is enabled. */
  scorers: ScorerTally[];
  /** Plain lines saying why `partial` is true and what that does to the figures; empty when it is false. */
  partialBecause: string[];
  /** Why a figure is null or partial, keyed by its path in this object. */
  reasons: Record<string, string>;
}

const FINISHED: readonly JobState[] = ['done', 'failed', 'quarantined'];
const MINUTE_MS = 60_000;

/** Middle value, or the mean of the two middle values; Decimal so money medians do not drift. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? upper : new Decimal(sorted[mid - 1] ?? 0).plus(upper).dividedBy(2).toNumber();
}

/** Nearest-rank 90th percentile: the value nine in ten are at or below. */
export function p90(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * 0.9) - 1] ?? null;
}

function share(part: number, whole: number): number | null {
  return whole === 0 ? null : new Decimal(part).dividedBy(whole).toDecimalPlaces(4).toNumber();
}

function minutes(fromIso: string, toIso: string): number | undefined {
  const span = Date.parse(toIso) - Date.parse(fromIso);
  return Number.isNaN(span) || span < 0 ? undefined : new Decimal(span).dividedBy(MINUTE_MS).toDecimalPlaces(1).toNumber();
}

function groupByRun(events: readonly RunEvent[]): Map<string, RunEvent[]> {
  const runs = new Map<string, RunEvent[]>();
  for (const event of events) {
    const list = runs.get(event.runId);
    if (list === undefined) runs.set(event.runId, [event]);
    else list.push(event);
  }
  return runs;
}

function attemptOf(event: RunEvent): number {
  const value = event.payload.attempt;
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : 1;
}

/** Per workflow step, first start to last finish or failure in each run; a step with no end in the same run (still running, or paused at a gate) is left out. */
function stepSpans(runs: Map<string, RunEvent[]>): Map<string, { workflow: string; step: string; values: number[] }> {
  const spans = new Map<string, { workflow: string; step: string; values: number[] }>();
  for (const events of runs.values()) {
    const started = new Map<string, string>();
    const ended = new Map<string, string>();
    for (const event of events) {
      if (event.step === undefined) continue;
      if (event.type === 'step.started' && !started.has(event.step)) started.set(event.step, event.timestamp);
      if (event.type === 'step.finished' || event.type === 'step.failed') ended.set(event.step, event.timestamp);
    }
    const workflow = events[0]?.workflow ?? '';
    for (const [step, start] of started) {
      const end = ended.get(step);
      const span = end === undefined ? undefined : minutes(start, end);
      if (span === undefined) continue;
      const key = `${workflow}/${step}`;
      const entry = spans.get(key);
      if (entry === undefined) spans.set(key, { workflow, step, values: [span] });
      else entry.values.push(span);
    }
  }
  return spans;
}

/** One row per workflow step, grouped by workflow in the order each step was first seen. */
function stepTimes(runs: Map<string, RunEvent[]>): StepTime[] {
  const rows = [...stepSpans(runs).values()].map(({ workflow, step, values }) => ({ workflow, step, medianMinutes: median(values) ?? 0, p90Minutes: p90(values) ?? 0, runs: values.length }));
  return rows.sort((a, b) => a.workflow.localeCompare(b.workflow));
}

/** The older shape: one median per step name, across workflows. */
function stepMedians(runs: Map<string, RunEvent[]>): Record<string, number> {
  const byStep = new Map<string, number[]>();
  for (const { step, values } of stepSpans(runs).values()) byStep.set(step, [...(byStep.get(step) ?? []), ...values]);
  return Object.fromEntries([...byStep].map(([step, values]) => [step, median(values) ?? 0]));
}

/** Rows that repeat a job key already seen in the window, not counting resumes: the work was sent again. */
function resendsOf(jobs: readonly WindowJob[]): number {
  const seen = new Set<string>();
  let resends = 0;
  for (const job of jobs.filter((each) => each.source !== RESUME_SOURCE)) {
    if (seen.has(job.key)) resends += 1;
    seen.add(job.key);
  }
  return resends;
}

/**
 * One finished ticket per job key: its newest row in the window. It was hands-off when that row delivered, it is the
 * key's only row (not resent and not resumed), no run of the key waited at a human gate, and no one steered it.
 */
function autonomyOf(jobs: readonly WindowJob[], involvedKeys: ReadonlySet<string>): NonNullable<MetricsSummary['autonomy']> {
  const byKey = new Map<string, WindowJob[]>();
  for (const job of jobs.filter((each) => each.ticket)) byKey.set(job.key, [...(byKey.get(job.key) ?? []), job]);
  const finished = [...byKey.values()].filter((rows) => { const last = rows[rows.length - 1]; return last !== undefined && FINISHED.includes(last.state) && !isPlanPendingJob(last); });
  const handsOff = finished.filter(([only, ...rest]) => only !== undefined && rest.length === 0 && only.source !== RESUME_SOURCE && isDeliveredJob(only) && !involvedKeys.has(only.key)).length;
  return { finished: finished.length, handsOff, rate: share(handsOff, finished.length) };
}

/** Delivered share and cycle time count tickets only; defects, alerts, changes and signals are in the state counts. */
function jobFigures(jobs: readonly WindowJob[], reasons: Record<string, string>): Pick<MetricsSummary, 'jobs' | 'delivered' | 'quarantined'> & { cycle: number | null; deliveredKeys: Set<string> } {
  const counts = Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<JobState, number>;
  for (const job of jobs) counts[job.state] += 1;
  const finishedJobs = jobs.filter((job) => FINISHED.includes(job.state));
  // A plan waiting at its gate, or being resumed, ends the job as done, but the ticket is not finished, so it is left out of the delivered share.
  const finishedTickets = finishedJobs.filter((job) => job.ticket && !isPlanPendingJob(job));
  const delivered = finishedTickets.filter(isDeliveredJob);
  const cycle = median(finishedTickets.flatMap((job) => minutes(job.createdAt, job.updatedAt) ?? []));
  if (finishedTickets.length === 0) reasons['delivered.share'] = 'no finished tickets in the window';
  if (cycle === null) reasons['cycleTime.medianMinutes'] = 'no finished tickets in the window';
  return {
    jobs: { counts, finished: finishedJobs.length, finishedTickets: finishedTickets.length },
    delivered: { count: delivered.length, share: share(delivered.length, finishedTickets.length) },
    quarantined: counts.quarantined,
    cycle,
    deliveredKeys: new Set(delivered.map((job) => job.key)),
  };
}

function costlyRuns(rows: readonly RunCostRow[], jobs: readonly WindowJob[] | undefined): CostlyRun[] {
  const newest = new Map((jobs ?? []).map((job) => [job.key, job]));
  // A row with no ticket in its run id (the improvement report's model step, `factory-improve-…`) has no ticket or title to show here; it still counts in the totals.
  return rows
    .filter((row) => eventIdOf(row.runId) !== '')
    .sort((a, b) => b.amount - a.amount || a.runId.localeCompare(b.runId))
    .slice(0, MOST_EXPENSIVE_RUNS)
    .map((row) => {
      const job = newest.get(eventIdOf(row.runId));
      return { runId: row.runId, ticket: eventIdOf(row.runId), title: job?.summary ?? null, amount: row.amount, link: PULL_REQUEST_LINK.exec(job?.result ?? '')?.[1] ?? null };
    });
}

function costFigures(rows: readonly RunCostRow[], jobs: readonly WindowJob[] | undefined, deliveredKeys: Set<string> | undefined, reasons: Record<string, string>): MetricsSummary['cost'] {
  const currencies = new Set(rows.map((row) => row.currency));
  if (rows.length === 0) {
    reasons.cost = 'no run costs recorded in the window';
    return null;
  }
  if (currencies.size > 1) {
    reasons.cost = 'runs in the window were priced in more than one currency';
    return null;
  }
  const perChange = new Map<string, Decimal>();
  for (const row of rows) {
    const key = eventIdOf(row.runId);
    if (deliveredKeys?.has(key) === true) perChange.set(key, (perChange.get(key) ?? new Decimal(0)).plus(row.amount));
  }
  const medianPerDeliveredChange = median([...perChange.values()].map((amount) => amount.toNumber()));
  if (deliveredKeys === undefined) reasons['cost.medianPerDeliveredChange'] = 'the job ledger is off (JOB_LEDGER_ENABLED), so delivered changes are unknown';
  else if (medianPerDeliveredChange === null) reasons['cost.medianPerDeliveredChange'] = 'no delivered change in the window has a recorded cost';
  return {
    currency: [...currencies][0] ?? '',
    total: rows.reduce((sum, row) => sum.plus(row.amount), new Decimal(0)).toNumber(),
    runs: rows.length,
    medianPerRun: median(rows.map((row) => row.amount)),
    medianPerDeliveredChange,
    estimatedShare: share(rows.filter((row) => row.status !== 'actual').length, rows.length) ?? 0,
    mostExpensive: costlyRuns(rows, jobs),
  };
}

/** Read-only figures over data the factory already stores: the job ledger, the run events and the run costs. */
export function summariseMetrics(input: MetricsInput): MetricsSummary {
  const reasons: Record<string, string> = input.steers === undefined ? { 'interventions.steers': STEERS_REASON } : {};
  const jobs = input.jobs === undefined ? undefined : jobFigures(input.jobs, reasons);
  if (jobs === undefined) {
    const off = 'the job ledger is off (JOB_LEDGER_ENABLED)';
    for (const key of ['jobs', 'delivered', 'quarantined', 'cycleTime.medianMinutes', 'autonomy', 'interventions.quarantines', 'interventions.resumes']) reasons[key] = off;
  }
  const runs = groupByRun(input.events);
  const oldestRun = input.events[0]?.runId;
  if (input.eventsTruncated && oldestRun !== undefined) runs.delete(oldestRun);
  const finishedRuns = [...runs.values()].flatMap((events) => {
    const finished = events.find((event) => event.type === 'run.finished');
    return finished === undefined ? [] : [{ attempts: Math.max(...events.map(attemptOf)), succeeded: finished.outcome === 'succeeded' }];
  });
  const heldAtGate = [...runs.values()].filter((events) => events[events.length - 1]?.type === 'gate.waiting').length;
  if (finishedRuns.length === 0) reasons.attempts = 'no finished runs in the window';
  if (input.eventsTruncated) {
    const cut = `only the newest ${MAX_METRIC_EVENTS} run events were read, so run figures cover the most recent runs only`;
    for (const key of ['attempts', 'heldAtGate', 'cycleTime.stepMedianMinutes', 'cycleTime.steps', ...(jobs === undefined ? [] : ['autonomy'])]) reasons[key] = cut;
  }
  if (input.gatesAnswered === undefined) reasons['interventions.gateDecisions'] = 'the gate store was not read';
  const gatedKeys = new Set([...runs.values()].flatMap((events) => (events.some((event) => event.type === 'gate.waiting') ? [eventIdOf(events[0]?.runId ?? '')] : [])));
  if (input.costs === undefined) reasons.cost = 'cost tracking is off (COST_PRICING_PATH)';
  const steps = stepTimes(runs);
  const autonomy = input.jobs === undefined ? null : autonomyOf(input.jobs, new Set([...gatedKeys, ...(input.steers ?? []).map((steer) => steer.key)]));
  if (autonomy?.rate === null) reasons['autonomy.rate'] = 'no finished tickets in the window';
  const jobsDays = Math.min(input.days, input.retention?.jobsDays ?? input.days);
  const runsDays = Math.min(input.days, input.retention?.eventsDays ?? input.days);
  if (jobs !== undefined && jobsDays < input.days) reasons['coverage.jobsDays'] = `finished jobs are kept ${jobsDays} days (JOB_LEDGER_RETENTION_DAYS), so job figures cover only the last ${jobsDays} days`;
  if (runsDays < input.days) reasons['coverage.runsDays'] = `run events are kept ${runsDays} days (EVENTS_RETENTION_DAYS), so run figures cover only the last ${runsDays} days`;
  const missedGates = 'gate waits before that are not seen, so the hands-off share may read high';
  const partialBecause = [
    ...(jobs !== undefined && jobsDays < input.days ? [reasons['coverage.jobsDays'] ?? ''] : []),
    ...(runsDays < input.days ? [`${reasons['coverage.runsDays'] ?? ''}; ${missedGates}`] : []),
    ...(input.eventsTruncated ? [`only the newest ${MAX_METRIC_EVENTS.toLocaleString('en-US')} run events were read; ${missedGates}`] : []),
  ];
  return {
    window: { from: input.from.toISOString(), to: input.to.toISOString(), days: input.days },
    coverage: { jobsDays, runsDays, costDays: input.days },
    partial: input.eventsTruncated || (jobs !== undefined && jobsDays < input.days) || runsDays < input.days,
    jobs: jobs?.jobs ?? null,
    delivered: jobs?.delivered ?? null,
    quarantined: jobs?.quarantined ?? null,
    heldAtGate,
    attempts: {
      finishedRuns: finishedRuns.length,
      median: median(finishedRuns.map((run) => run.attempts)),
      repairedShare: share(finishedRuns.filter((run) => run.succeeded && run.attempts > 1).length, finishedRuns.length),
    },
    cycleTime: { medianMinutes: jobs?.cycle ?? null, stepMedianMinutes: stepMedians(runs), steps },
    cost: input.costs === undefined ? null : costFigures(input.costs, input.jobs, jobs?.deliveredKeys, reasons),
    autonomy,
    interventions: {
      gateDecisions: input.gatesAnswered ?? null,
      steers: input.steers?.length ?? null,
      quarantines: jobs?.quarantined ?? null,
      resumes: input.jobs?.filter((job) => job.source === RESUME_SOURCE).length ?? null,
      resends: input.jobs === undefined ? null : resendsOf(input.jobs),
    },
    scorers: tallyScores([...runs.values()].flatMap((events) => {
      const scores = runScoresSchema.safeParse(events.find((event) => event.type === 'run.finished')?.payload.scores);
      return scores.success ? scores.data : [];
    })),
    partialBecause,
    reasons,
  };
}
