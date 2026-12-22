import type { Fault, StopCause } from '../fault/taxonomy';
import type { HookPoint } from '../ports/hook';
import type { SteeringNote } from './run-registry';
import type { StepInput, StepResult, Workflow } from '../ports/workflow';

/** Extra data a step may pass to a hook it calls mid-step. */
export interface StepHookExtras {
  diff?: string;
}

/**
 * What the engine hands a step. It extends the port's StepInput, so any port `WorkflowStep` also runs here.
 * `heartbeat` resets the idle timer; `hook` calls a hook point the step definition declared.
 */
export interface StepContext extends StepInput {
  workflowId: string;
  /** Names this run alone, so a pull request can be traced to it. */
  runId: string;
  stepId: string;
  /** 1-based attempt number for this step. */
  attempt: number;
  maxAttempts: number;
  heartbeat(): void;
  /** Steering notes a person sent to this run since the last call; empty when none or no registry. */
  steering(): SteeringNote[];
  /** Hook notes gathered so far in this run, for example to add to a PR body. */
  annotations(): string[];
  hook(point: HookPoint, extras?: StepHookExtras): Promise<{ blocked: false } | { blocked: true; reason: string }>;
}

/** A failure that retrying cannot fix; the engine quarantines at once instead of spending the attempt cap. */
export interface FinalFailure {
  status: 'failed';
  reason: string;
  retryable: false;
}

export type EngineStepResult = StepResult | FinalFailure;

export interface RuntimeStep {
  readonly id: string;
  run(input: StepContext): Promise<EngineStepResult>;
}

/** Handed to the quarantine handler; it must keep the work somewhere a human can read it, never delete it. */
export interface QuarantineRequest {
  stepId: string;
  cause: StopCause;
  reason: string;
  attempts: number;
  outputs: Readonly<Record<string, unknown>>;
}

/** Everything the engine needs to run one workflow for one event. Built fresh per run, so steps may keep run state. */
export interface WorkflowRuntime<TPreserved = unknown> {
  definition: Workflow;
  steps: Record<string, RuntimeStep>;
  /** Attempts allowed per step id; default 1, capped at MAX_STEP_ATTEMPTS. */
  attempts?: Record<string, number>;
  /** Abandon an attempt after this long with no heartbeat. Steps without an entry have no idle limit. */
  idleTimeoutMs?: Record<string, number>;
  /** Required, so no workflow can be built that drops failed work. */
  quarantine: (request: QuarantineRequest) => Promise<TPreserved>;
  /** Always runs at the end, even after a throw. Errors here are logged, not raised. */
  cleanup?: () => Promise<void>;
}

export type WorkflowRunResult<TPreserved = unknown> =
  | { status: 'completed'; workflowId: string; outputs: Record<string, unknown>; annotations: string[] }
  | { status: 'skipped'; workflowId: string; stepId: string; reason: string; outputs: Record<string, unknown>; annotations: string[] }
  | { status: 'paused'; workflowId: string; stepId: string; gateId: string; outputs: Record<string, unknown>; annotations: string[] }
  | {
      status: 'quarantined' | 'blocked';
      workflowId: string;
      stepId: string;
      cause: StopCause;
      reason: string;
      attempts: number;
      fault: Fault;
      /** What the quarantine handler kept, for example a branch name. */
      preserved: TPreserved;
      outputs: Record<string, unknown>;
      annotations: string[];
    }
  | { status: 'not_triggered'; workflowId: string; reason: string };
