import type { Gate } from '../ports/gate';
import type { WorkEvent } from '../ports/work-event';
import { runWorkflow, type RunOptions, type RunResult } from '../workflows/engine';
import type { RuntimeStep, WorkflowRuntime } from '../workflows/types';
import type { GateStore, ResumePoint } from './types';

/** What the step that paused at a gate sees as its own output once a human has confirmed. */
export interface ConfirmedGateOutput {
  gateId: string;
  state: 'confirmed';
  confirmedBy: string;
  confirmedAt: string;
  /** Items a reviewer approved, edited or added; rejected items are left out. */
  acceptedItemIds: string[];
  items: Gate['items'];
}

/** Builds a fresh runtime for a workflow id, the same way the catalogue does for a new event. */
export type RuntimeFactory = (workflowId: string, event: WorkEvent) => WorkflowRuntime<unknown> | undefined;

export type RunTail = (runtime: WorkflowRuntime<unknown>, event: WorkEvent, options: RunOptions) => Promise<RunResult<unknown>>;

export interface ResumeDeps {
  store: Pick<GateStore, 'get' | 'audit' | 'resumePoint' | 'claimResume'>;
  runtimeFor: RuntimeFactory;
  options: RunOptions;
  /** Defaults to the engine's own runWorkflow. */
  run?: RunTail;
}

export type ResumeOutcome =
  | { status: 'resumed'; gateId: string; fromStep: string; result: RunResult<unknown> }
  | { status: 'not_confirmed'; gateId: string; state: Gate['state'] | 'missing' }
  | { status: 'already_resumed'; gateId: string }
  | { status: 'no_resume_point'; gateId: string }
  | { status: 'unknown_workflow'; gateId: string; workflowId: string }
  | { status: 'nothing_left'; gateId: string };

/** The stored event is the redacted copy, so the resumed run never sees the source payload. */
export function eventFromResumePoint(point: ResumePoint): WorkEvent {
  const { redacted: _redacted, ...event } = point.event;
  return { ...event, raw: undefined };
}

/**
 * Keeps only the steps after `afterStepId` and hands each one the saved outputs merged under the live ones. The
 * engine always starts at the first step of a definition, so slicing the definition is how a run re-enters at
 * the next step without an engine change. Returns undefined when the step is unknown or was the last one.
 */
export function tailRuntime(runtime: WorkflowRuntime<unknown>, afterStepId: string, seeded: Record<string, unknown>): WorkflowRuntime<unknown> | undefined {
  const index = runtime.definition.steps.findIndex((step) => step.id === afterStepId);
  if (index === -1) return undefined;
  const remaining = runtime.definition.steps.slice(index + 1);
  if (remaining.length === 0) return undefined;
  const steps: Record<string, RuntimeStep> = {};
  for (const definition of remaining) {
    const original = runtime.steps[definition.id];
    if (!original) return undefined;
    steps[definition.id] = { id: original.id, run: (input) => original.run({ ...input, previous: { ...seeded, ...input.previous } }) };
  }
  return { ...runtime, definition: { ...runtime.definition, steps: remaining }, steps };
}

export async function confirmedGateOutput(store: Pick<GateStore, 'audit'>, gate: Gate): Promise<ConfirmedGateOutput> {
  const rejected = new Set((await store.audit(gate.id)).filter((entry) => entry.decision === 'reject').map((entry) => entry.itemId));
  return {
    gateId: gate.id,
    state: 'confirmed',
    confirmedBy: gate.confirmedBy ?? 'unknown',
    confirmedAt: gate.confirmedAt ?? '',
    acceptedItemIds: gate.items.filter((item) => !rejected.has(item.id)).map((item) => item.id),
    items: gate.items.filter((item) => !rejected.has(item.id)),
  };
}

/**
 * Re-enters a paused run at the step after its gate. Only a confirmed gate resumes, and only once: the claim is
 * taken in the store before any step runs, so a double click or a second replica cannot run the tail twice.
 */
export async function resumeFromGate(gateId: string, deps: ResumeDeps): Promise<ResumeOutcome> {
  const gate = await deps.store.get(gateId);
  if (!gate || gate.state !== 'confirmed') return { status: 'not_confirmed', gateId, state: gate?.state ?? 'missing' };
  const point = await deps.store.resumePoint(gateId);
  if (!point) return { status: 'no_resume_point', gateId };
  const event = eventFromResumePoint(point);
  const runtime = deps.runtimeFor(point.workflowId, event);
  if (!runtime) return { status: 'unknown_workflow', gateId, workflowId: point.workflowId };
  const seeded = { ...point.previous, [point.stepId]: await confirmedGateOutput(deps.store, gate) };
  const tail = tailRuntime(runtime, point.stepId, seeded);
  if (!tail) return { status: 'nothing_left', gateId };
  if (!(await deps.store.claimResume(gateId))) return { status: 'already_resumed', gateId };
  const result = await (deps.run ?? runWorkflow)(tail, event, deps.options);
  return { status: 'resumed', gateId, fromStep: tail.definition.steps[0]?.id ?? '', result };
}
