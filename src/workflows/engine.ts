import { classifyStop } from '../fault/taxonomy';
import { randomUUID } from 'node:crypto';
import type { Logger } from '../logging/logger';
import type { HookRunner } from '../hooks/runner';
import type { HookPoint } from '../ports/hook';
import type { PersonaRegistry } from '../ports/persona';
import type { EventSink, RunEventInput, RunOutcome } from '../ports/run-event';
import type { ChainState, WorkflowTrigger } from '../ports/workflow';
import { SEVERITIES, type WorkEvent } from '../ports/work-event';
import type { RunHandle, RunRegistry } from './run-registry';
import type { EngineStepResult, QuarantineRequest, RuntimeStep, StepContext, WorkflowRunResult, WorkflowRuntime } from './types';
import type { StopCause } from '../fault/taxonomy';

/** Same cap the ticket loop has always had: past three tries the agent is guessing and a human should look. */
export const MAX_STEP_ATTEMPTS = 3;

const DEFAULT_HOP_LIMIT = 3;

/** A broken workflow definition is a bug in the gateway, not an expected failure, so it throws. */
export class WorkflowDefinitionError extends Error {
  constructor(workflowId: string, reason: string) {
    super(`workflow ${workflowId} is invalid: ${reason}`);
    this.name = 'WorkflowDefinitionError';
  }
}

export interface RunOptions {
  logger: Logger;
  hooks?: HookRunner;
  /** When given, every persona a step names must exist. */
  personas?: Pick<PersonaRegistry, 'get'>;
  /** Lifecycle events for the live stream. Progress only: no ticket text, no failure reasons. */
  events?: EventSink;
  /** When given, the run can be stopped by a person while it is alive. */
  registry?: RunRegistry;
}

export interface StepRecord {
  stepId: string;
  status: EngineStepResult['status'] | 'idle_timeout' | 'cancelled';
  attempts: number;
}

export type RunResult<TPreserved> = WorkflowRunResult<TPreserved> & { steps?: StepRecord[] };

export function clampAttempts(requested: number | undefined): number {
  return Math.min(Math.max(requested ?? 1, 1), MAX_STEP_ATTEMPTS);
}

export function matchesTrigger(trigger: WorkflowTrigger, event: WorkEvent): boolean {
  if (!trigger.kinds.includes(event.kind)) return false;
  if (trigger.sources && !trigger.sources.includes(event.source)) return false;
  if (trigger.minSeverity === undefined) return true;
  if (event.severity === undefined) return false;
  return SEVERITIES.indexOf(event.severity) >= SEVERITIES.indexOf(trigger.minSeverity);
}

/** Event run ids only allow a narrow character set, and ticket ids come from outside. */
function runIdFor(workflowId: string, eventId: string): string {
  const safe = eventId.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 100);
  return `${workflowId}:${safe}:${randomUUID().slice(0, 8)}`;
}

function outcomeFor(status: string): RunOutcome {
  return status === 'completed' || status === 'skipped' ? 'succeeded' : 'failed';
}

function validate(runtime: WorkflowRuntime<unknown>, personas: RunOptions['personas']): void {
  const { definition, steps } = runtime;
  const ids = definition.steps.map((step) => step.id);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  if (duplicates.length > 0) throw new WorkflowDefinitionError(definition.id, `duplicate step ids ${duplicates.join(', ')}`);
  const missing = ids.filter((id) => steps[id] === undefined);
  if (missing.length > 0) throw new WorkflowDefinitionError(definition.id, `no code for steps ${missing.join(', ')}`);
  const unused = Object.keys(steps).filter((id) => !ids.includes(id));
  if (unused.length > 0) throw new WorkflowDefinitionError(definition.id, `code for undeclared steps ${unused.join(', ')}`);
  if (!personas) return;
  const unknownPersonas = definition.steps.flatMap((step) => (step.persona && !personas.get(step.persona) ? [step.persona] : []));
  if (unknownPersonas.length > 0) throw new WorkflowDefinitionError(definition.id, `unknown personas ${unknownPersonas.join(', ')}`);
}

type AttemptOutcome = { kind: 'result'; result: EngineStepResult } | { kind: 'idle_timeout'; idleMs: number } | { kind: 'cancelled' };

/**
 * Runs one attempt. With an idle limit, the attempt is abandoned when the step goes that long without a heartbeat:
 * its signal is aborted and its late result is ignored. The engine does not retry an abandoned attempt, because
 * the step may still be writing to shared state such as a worktree. A forced stop abandons the attempt the same way.
 */
async function runAttempt(step: RuntimeStep, buildContext: (heartbeat: () => void, signal: AbortSignal) => StepContext, idleMs: number | undefined, forceSignal: AbortSignal | undefined): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const forced = new Promise<AttemptOutcome>((resolve) => {
    const fire = (): void => {
      controller.abort();
      resolve({ kind: 'cancelled' });
    };
    if (forceSignal?.aborted === true) fire();
    else forceSignal?.addEventListener('abort', fire, { once: true });
  });
  if (idleMs === undefined) {
    const work = step.run(buildContext(() => undefined, controller.signal)).then((result): AttemptOutcome => ({ kind: 'result', result }));
    work.catch(() => undefined);
    return Promise.race([work, forced]);
  }
  let timer: NodeJS.Timeout | undefined;
  let fireIdle: () => void = () => undefined;
  const idle = new Promise<AttemptOutcome>((resolve) => {
    fireIdle = () => {
      controller.abort();
      resolve({ kind: 'idle_timeout', idleMs });
    };
  });
  const heartbeat = () => {
    clearTimeout(timer);
    timer = setTimeout(fireIdle, idleMs);
  };
  heartbeat();
  const work = step.run(buildContext(heartbeat, controller.signal)).then((result): AttemptOutcome => ({ kind: 'result', result }));
  work.catch(() => undefined);
  try {
    return await Promise.race([work, idle, forced]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs a workflow's steps in order for one event. Expected failures come back as typed results; only bugs and
 * broken infrastructure throw. A step that keeps failing past its attempt cap, or that a hook blocks, goes to the
 * workflow's quarantine handler, which keeps the work for a human. `cleanup` always runs.
 */
export async function runWorkflow<TPreserved>(runtime: WorkflowRuntime<TPreserved>, event: WorkEvent, options: RunOptions): Promise<RunResult<TPreserved>> {
  const { definition } = runtime;
  const workflowId = definition.id;
  validate(runtime as WorkflowRuntime<unknown>, options.personas);
  if (!matchesTrigger(definition.trigger, event)) {
    return { status: 'not_triggered', workflowId, reason: `event kind ${event.kind} from ${event.source} does not match the trigger` };
  }

  const log = options.logger.child({ workflowId, eventId: event.id, correlationId: event.correlationId });
  const hooks = options.hooks?.fork();
  const chain: ChainState = { correlationId: event.correlationId, hops: event.hops, hopLimit: definition.handoff?.hopLimit ?? DEFAULT_HOP_LIMIT, visited: [workflowId] };
  const outputs: Record<string, unknown> = {};
  const records: StepRecord[] = [];
  const annotations = (): string[] => [...(hooks?.annotations ?? [])];
  const runId = runIdFor(workflowId, event.id);
  const emit = (input: Omit<RunEventInput, 'runId' | 'workflow'>): void => {
    try {
      options.events?.emit({ ...input, runId, workflow: workflowId });
    } catch {
      // A broken sink must never stop a run; the sink logs its own failures.
    }
  };
  emit({ type: 'run.started' });
  const handle: RunHandle | undefined = options.registry?.register(runId);
  let cancelledBy: { mode: string; who: string } | undefined;

  const stop = async (stepId: string, cause: StopCause, reason: string, attempts: number): Promise<RunResult<TPreserved>> => {
    const request: QuarantineRequest = { stepId, cause, reason, attempts, outputs: { ...outputs } };
    const preserved = await runtime.quarantine(request);
    const status = cause === 'blocked' ? 'blocked' : 'quarantined';
    log.warn({ stepId, cause, attempts, status }, 'workflow stopped');
    return { status, workflowId, stepId, cause, reason, attempts, fault: classifyStop(cause, reason), preserved, outputs, annotations: annotations(), steps: records };
  };

  const cancel = (stepId: string, asked: { mode: string; who: string }, attempts: number): Promise<RunResult<TPreserved>> => {
    cancelledBy = asked;
    log.warn({ stepId, mode: asked.mode, who: asked.who }, 'run stopped by a person');
    return stop(stepId, 'cancelled', `stopped by ${asked.who} (${asked.mode}) at step ${stepId}`, attempts);
  };

  const runSteps = async (): Promise<RunResult<TPreserved>> => {
    for (const stepDefinition of definition.steps) {
      const step = runtime.steps[stepDefinition.id] as RuntimeStep;
      const maxAttempts = clampAttempts(runtime.attempts?.[step.id]);
      const idleMs = runtime.idleTimeoutMs?.[step.id];
      const declared = new Set<HookPoint>(stepDefinition.hookPoints);
      let lastReason = 'no attempts were made';

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const asked = handle?.requested();
        if (asked !== undefined) return cancel(step.id, asked, attempt - 1);
        const buildContext = (heartbeat: () => void, signal: AbortSignal): StepContext => ({
          event,
          chain,
          previous: { ...outputs },
          signal,
          workflowId,
          runId,
          stepId: step.id,
          attempt,
          maxAttempts,
          heartbeat,
          steering: () => handle?.takeSteering() ?? [],
          annotations,
          hook: async (point, extras) => {
            if (!declared.has(point)) throw new WorkflowDefinitionError(workflowId, `step ${step.id} raised undeclared hook point ${point}`);
            if (!hooks) return { blocked: false };
            const verdict = await hooks.run({ point, workflowId, stepId: step.id, event, diff: extras?.diff });
            return verdict.action === 'block' ? { blocked: true, reason: `${verdict.hookId}: ${verdict.reason}` } : { blocked: false };
          },
        });

        emit({ type: 'step.started', step: step.id, payload: { attempt, maxAttempts } });
        const tracked = (heartbeat: () => void, signal: AbortSignal): StepContext =>
          buildContext(() => {
            handle?.beat();
            heartbeat();
          }, signal);
        const outcome = await runAttempt(step, tracked, idleMs, handle?.forceSignal);
        if (outcome.kind === 'cancelled') {
          emit({ type: 'step.failed', step: step.id, payload: { attempt, maxAttempts, cause: 'cancelled', fault: classifyStop('cancelled', '') } });
          records.push({ stepId: step.id, status: 'cancelled', attempts: attempt });
          return cancel(step.id, handle?.requested() ?? { mode: 'force', who: 'unknown' }, attempt);
        }
        if (outcome.kind === 'idle_timeout') {
          emit({ type: 'step.failed', step: step.id, payload: { attempt, maxAttempts, cause: 'idle_timeout', fault: classifyStop('idle_timeout', '') } });
          records.push({ stepId: step.id, status: 'idle_timeout', attempts: attempt });
          log.warn({ stepId: step.id, attempt, maxAttempts }, 'step idle timeout');
          return stop(step.id, 'idle_timeout', `step ${step.id} was idle for ${outcome.idleMs}ms`, attempt);
        }

        const { result } = outcome;
        records.push({ stepId: step.id, status: result.status, attempts: attempt });
        if (result.status === 'done') {
          emit({ type: 'step.finished', step: step.id, payload: { attempt, ...result.eventPayload } });
          outputs[step.id] = result.output;
          break;
        }
        if (result.status === 'skipped') emit({ type: 'step.finished', step: step.id, payload: { attempt, skipped: true } });
        if (result.status === 'paused') emit({ type: 'gate.waiting', step: step.id, payload: { gateId: result.gateId } });
        if (result.status === 'blocked' || result.status === 'failed') emit({ type: 'step.failed', step: step.id, payload: { attempt, maxAttempts, cause: result.status, fault: classifyStop(result.status === 'blocked' ? 'blocked' : 'failed', result.reason), ...('eventPayload' in result ? result.eventPayload : undefined) } });
        if (result.status === 'skipped') return { status: 'skipped', workflowId, stepId: step.id, reason: result.reason, outputs, annotations: annotations(), steps: records };
        if (result.status === 'paused') return { status: 'paused', workflowId, stepId: step.id, gateId: result.gateId, outputs, annotations: annotations(), steps: records };
        if (result.status === 'blocked') return stop(step.id, 'blocked', result.reason, attempt);
        if ('retryable' in result) return stop(step.id, 'failed', result.reason, attempt);
        lastReason = result.reason;
        if (attempt < maxAttempts) log.info({ stepId: step.id, attempt, maxAttempts }, 'step failed; retrying');
      }

      if (!(step.id in outputs)) return stop(step.id, 'failed', lastReason, maxAttempts);
    }
    return { status: 'completed', workflowId, outputs, annotations: annotations(), steps: records };
  };

  let outcomeLabel = 'error';
  try {
    const result = await runSteps();
    outcomeLabel = result.status;
    return result;
  } finally {
    // A paused run is waiting on a human, so it has not finished.
    handle?.release();
    if (outcomeLabel !== 'paused') {
      const note = cancelledBy === undefined ? {} : { payload: { stoppedBy: cancelledBy.who, mode: cancelledBy.mode } };
      emit({ type: 'run.finished', outcome: cancelledBy === undefined ? outcomeFor(outcomeLabel) : 'cancelled', ...note });
    }
    await raiseAfterOutcome(hooks, workflowId, event, outcomeLabel, log);
    if (runtime.cleanup) {
      await runtime.cleanup().catch((error: unknown) => {
        log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'workflow cleanup failed');
      });
    }
  }
}

/** Nothing is left to stop at this point, so a block here is logged and ignored. */
async function raiseAfterOutcome(hooks: HookRunner | undefined, workflowId: string, event: WorkEvent, outcome: string, log: Logger): Promise<void> {
  if (!hooks?.has('afterOutcome')) return;
  const verdict = await hooks.run({ point: 'afterOutcome', workflowId, event, outcome });
  if (verdict.action === 'block') log.warn({ hookId: verdict.hookId }, 'afterOutcome hook asked to block; ignored because the run has ended');
}

export type WorkflowFactory = (event: WorkEvent) => WorkflowRuntime<unknown>;

/** Named workflows. A factory builds a fresh runtime per event, so step state never leaks between runs. */
export class WorkflowCatalog {
  constructor(private readonly factories: Readonly<Record<string, WorkflowFactory>>) {}

  names(): string[] {
    return Object.keys(this.factories);
  }

  async run(name: string, event: WorkEvent, options: RunOptions): Promise<RunResult<unknown>> {
    const factory = this.factories[name];
    if (!factory) return { status: 'not_triggered', workflowId: name, reason: `no workflow named ${name}` };
    return runWorkflow(factory(event), event, options);
  }
}
