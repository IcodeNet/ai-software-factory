import type { RunEvent } from '../ports/run-event';

export type StepState = 'running' | 'passed' | 'failed' | 'skipped' | 'waiting';

export interface TrailReview {
  /** Which try this review judged. */
  attempt: number;
  provider: string;
  approved: boolean;
  /** One per reviewer when a panel of agents reviewed; absent for a score-based gate. */
  verdicts?: { reviewer: string; approved: boolean; findings: number }[];
}

export interface TrailStep {
  step: string;
  state: StepState;
  /** The last try this step started, and how many it may have; only steps that retry report them. */
  attempt?: number;
  maxAttempts?: number;
  /** One per try that reached the review gate, oldest first. */
  reviews?: TrailReview[];
}

/** One run as a person reads it on a ticket card: each step's last state, the try count, and the fault that stopped it. */
export interface RunTrail {
  runId: string;
  steps: TrailStep[];
  fault?: { code: string; action: string };
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

function verdictsOf(value: unknown): TrailReview['verdicts'] {
  if (!Array.isArray(value)) return undefined;
  const verdicts = value.flatMap((raw: unknown) => {
    if (typeof raw !== 'object' || raw === null) return [];
    const record = raw as Record<string, unknown>;
    return typeof record.reviewer === 'string' && typeof record.approved === 'boolean' && typeof record.findings === 'number' ? [{ reviewer: record.reviewer, approved: record.approved, findings: record.findings }] : [];
  });
  return verdicts.length === 0 ? undefined : verdicts;
}

function reviewOf(value: unknown, attempt: number | undefined): TrailReview | undefined {
  if (typeof value !== 'object' || value === null || attempt === undefined) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.provider !== 'string' || typeof record.approved !== 'boolean') return undefined;
  const verdicts = verdictsOf(record.verdicts);
  return { attempt, provider: record.provider, approved: record.approved, ...(verdicts === undefined ? {} : { verdicts }) };
}

function faultOf(value: unknown): { code: string; action: string } | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  return typeof record.code === 'string' && typeof record.action === 'string' ? { code: record.code, action: record.action } : undefined;
}

const STATE_OF: Partial<Record<RunEvent['type'], StepState>> = { 'step.started': 'running', 'step.finished': 'passed', 'step.failed': 'failed', 'gate.waiting': 'waiting' };

/** Folds a run's events, oldest first, into one entry per step in the order the steps first appeared. */
export function runTrail(runId: string, events: readonly RunEvent[]): RunTrail {
  const steps = new Map<string, TrailStep>();
  const faults = new Map<string, NonNullable<RunTrail['fault']>>();
  let lastFailed: string | undefined;
  for (const event of events) {
    const base = STATE_OF[event.type];
    if (event.step === undefined || base === undefined) continue;
    const state: StepState = event.type === 'step.finished' && event.payload.skipped === true ? 'skipped' : base;
    const previous = steps.get(event.step);
    const attempt = numberOf(event.payload.attempt) ?? previous?.attempt;
    const maxAttempts = numberOf(event.payload.maxAttempts) ?? previous?.maxAttempts;
    const review = reviewOf(event.payload.review, numberOf(event.payload.attempt));
    const reviews = review === undefined ? previous?.reviews : [...(previous?.reviews ?? []), review];
    steps.set(event.step, { step: event.step, state, ...(attempt === undefined ? {} : { attempt }), ...(maxAttempts === undefined ? {} : { maxAttempts }), ...(reviews === undefined ? {} : { reviews }) });
    const stepFault = event.type === 'step.failed' ? faultOf(event.payload.fault) : undefined;
    if (stepFault !== undefined) {
      faults.set(event.step, stepFault);
      lastFailed = event.step;
    } else if (event.type !== 'step.failed') faults.delete(event.step);
  }
  const fault = lastFailed === undefined || steps.get(lastFailed)?.state !== 'failed' ? undefined : faults.get(lastFailed);
  return { runId, steps: [...steps.values()], ...(fault === undefined ? {} : { fault }) };
}
