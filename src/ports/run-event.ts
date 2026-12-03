import { z } from 'zod';

/** Lifecycle events a workflow run emits. They describe progress only; they never carry work content. */
export const RUN_EVENT_TYPES = ['run.started', 'step.started', 'step.finished', 'step.failed', 'gate.waiting', 'run.finished'] as const;

export type RunEventType = (typeof RUN_EVENT_TYPES)[number];

export const RUN_OUTCOMES = ['succeeded', 'failed', 'cancelled'] as const;

export type RunOutcome = (typeof RUN_OUTCOMES)[number];

/** Types that belong to one step, so they must name it. */
const STEP_SCOPED: readonly RunEventType[] = ['step.started', 'step.finished', 'step.failed', 'gate.waiting'];

/** Largest stored payload, as UTF-8 JSON. Bigger payloads are replaced with a marker, never rejected. */
export const MAX_RUN_EVENT_PAYLOAD_BYTES = 2048;

export const RUN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
/** The event id inside a run id `<workflow>:<event id>:<suffix>`; a job's key is that event id. */
export function eventIdOf(runId: string): string {
  return runId.split(':').slice(1, -1).join(':');
}

const NAME_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

export type RunEventPayload = Record<string, unknown>;

/** What a caller hands to EventSink.emit. The sink adds id and timestamp when missing, and redacts the payload. */
export interface RunEventInput {
  type: RunEventType;
  runId: string;
  workflow: string;
  /** Required for step.* and gate.waiting. */
  step?: string;
  /** Required for run.finished. */
  outcome?: RunOutcome;
  payload?: RunEventPayload;
  id?: string;
  /** ISO-8601 in UTC. */
  timestamp?: string;
}

/** A stored event. `seq` is assigned by the log, only grows, and is the SSE event id used for replay. */
export interface RunEvent {
  seq: number;
  id: string;
  type: RunEventType;
  runId: string;
  workflow: string;
  step?: string;
  outcome?: RunOutcome;
  timestamp: string;
  /** Already redacted and size-capped. */
  payload: RunEventPayload;
}

/** Checks an event after redaction and before it is written. */
export const runEventSchema = z
  .object({
    id: z.string().min(1).max(100),
    type: z.enum(RUN_EVENT_TYPES),
    runId: z.string().regex(RUN_ID_PATTERN),
    workflow: z.string().regex(NAME_PATTERN),
    step: z.string().regex(NAME_PATTERN).optional(),
    outcome: z.enum(RUN_OUTCOMES).optional(),
    timestamp: z.iso.datetime(),
    payload: z.record(z.string(), z.unknown()),
  })
  .superRefine((event, context) => {
    if (STEP_SCOPED.includes(event.type) && event.step === undefined) context.addIssue({ code: 'custom', path: ['step'], message: `is required for ${event.type}` });
    if (event.type === 'run.finished' && event.outcome === undefined) context.addIssue({ code: 'custom', path: ['outcome'], message: 'is required for run.finished' });
    if (event.type !== 'run.finished' && event.outcome !== undefined) context.addIssue({ code: 'custom', path: ['outcome'], message: 'is only allowed on run.finished' });
  });

/**
 * Where a workflow engine reports progress. emit never throws: a broken event store must not stop a run,
 * so a rejected or failed write is logged and dropped.
 */
export interface EventSink {
  emit(event: RunEventInput): void;
}

export type RunStatus = RunOutcome | 'running' | 'waiting';

export interface RunSummary {
  runId: string;
  workflow: string;
  status: RunStatus;
  startedAt: string;
  lastEventAt: string;
  eventCount: number;
}

/** Read side of the event log, used by the read-only HTTP stream. */
export interface RunEventReader {
  /** Events with seq greater than `afterSeq`, oldest first. */
  since(afterSeq: number, limit: number): RunEvent[];
  listRuns(limit: number): RunSummary[];
  getRun(runId: string): { summary: RunSummary; events: RunEvent[] } | undefined;
  /** Called once per stored event; returns an unsubscribe function. */
  subscribe(listener: (event: RunEvent) => void): () => void;
}
