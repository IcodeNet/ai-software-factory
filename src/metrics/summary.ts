import { Decimal } from 'decimal.js';
import type { RunCostRow } from '../cost/sqlite-run-cost-store';
import { isDeliveredJob } from '../gateway/job-result';
import { JOB_STATES, type JobState, type WindowJob } from '../ledger/job-ledger';
import { eventIdOf, type RunEvent } from '../ports/run-event';

export const DEFAULT_METRIC_DAYS = 30;
export const MAX_METRIC_DAYS = 365;
/** Bounds one summary's read of the event log; past it the newest events are kept and the run figures say they are partial. */
export const MAX_METRIC_EVENTS = 100_000;

export const AUTONOMY_REASON = 'needs merge data from the code host: the factory opens pull requests but never merges them';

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
  cycleTime: { medianMinutes: number | null; stepMedianMinutes: Record<string, number> };
  cost: { currency: string; total: number; runs: number; medianPerRun: number | null; medianPerDeliveredChange: number | null; estimatedShare: number } | null;
  autonomy: null;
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

/** Per step, first start to last finish or failure in each run; a step with no end yet is left out. */
function stepMinutes(runs: Map<string, RunEvent[]>): Record<string, number> {
  const spans = new Map<string, number[]>();
  for (const events of runs.values()) {
    const started = new Map<string, string>();
    const ended = new Map<string, string>();
    for (const event of events) {
      if (event.step === undefined) continue;
      if (event.type === 'step.started' && !started.has(event.step)) started.set(event.step, event.timestamp);
      if (event.type === 'step.finished' || event.type === 'step.failed') ended.set(event.step, event.timestamp);
    }
    for (const [step, start] of started) {
      const end = ended.get(step);
      const span = end === undefined ? undefined : minutes(start, end);
      if (span === undefined) continue;
      const list = spans.get(step);
      if (list === undefined) spans.set(step, [span]);
      else list.push(span);
    }
  }
  return Object.fromEntries([...spans].map(([step, values]) => [step, median(values) ?? 0]));
}

/** Delivered share and cycle time count tickets only; defects, alerts, changes and signals are in the state counts. */
function jobFigures(jobs: readonly WindowJob[], reasons: Record<string, string>): Pick<MetricsSummary, 'jobs' | 'delivered' | 'quarantined'> & { cycle: number | null; deliveredKeys: Set<string> } {
  const counts = Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<JobState, number>;
  for (const job of jobs) counts[job.state] += 1;
  const finishedJobs = jobs.filter((job) => FINISHED.includes(job.state));
  const finishedTickets = finishedJobs.filter((job) => job.ticket);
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

function costFigures(rows: readonly RunCostRow[], deliveredKeys: Set<string> | undefined, reasons: Record<string, string>): MetricsSummary['cost'] {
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
  };
}

/** Read-only figures over data the factory already stores: the job ledger, the run events and the run costs. */
export function summariseMetrics(input: MetricsInput): MetricsSummary {
  const reasons: Record<string, string> = { autonomy: AUTONOMY_REASON };
  const jobs = input.jobs === undefined ? undefined : jobFigures(input.jobs, reasons);
  if (jobs === undefined) {
    const off = 'the job ledger is off (JOB_LEDGER_ENABLED)';
    for (const key of ['jobs', 'delivered', 'quarantined', 'cycleTime.medianMinutes']) reasons[key] = off;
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
    for (const key of ['attempts', 'heldAtGate', 'cycleTime.stepMedianMinutes']) reasons[key] = cut;
  }
  if (input.costs === undefined) reasons.cost = 'cost tracking is off (COST_PRICING_PATH)';
  const jobsDays = Math.min(input.days, input.retention?.jobsDays ?? input.days);
  const runsDays = Math.min(input.days, input.retention?.eventsDays ?? input.days);
  if (jobs !== undefined && jobsDays < input.days) reasons['coverage.jobsDays'] = `finished jobs are kept ${jobsDays} days (JOB_LEDGER_RETENTION_DAYS), so job figures cover only the last ${jobsDays} days`;
  if (runsDays < input.days) reasons['coverage.runsDays'] = `run events are kept ${runsDays} days (EVENTS_RETENTION_DAYS), so run figures cover only the last ${runsDays} days`;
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
    cycleTime: { medianMinutes: jobs?.cycle ?? null, stepMedianMinutes: stepMinutes(runs) },
    cost: input.costs === undefined ? null : costFigures(input.costs, jobs?.deliveredKeys, reasons),
    autonomy: null,
    reasons,
  };
}
