import type { HookPoint } from './hook';
import type { Severity, WorkEvent, WorkEventKind } from './work-event';

/** Which events start a workflow. Every listed field must match. */
export interface WorkflowTrigger {
  kinds: WorkEventKind[];
  /** Only events at or above this severity. */
  minSeverity?: Severity;
  sources?: string[];
}

export interface WorkflowStepDefinition {
  id: string;
  /** Persona that does the step; omitted for plain code steps such as `verify`. */
  persona?: string;
  /** Hook points the gateway calls around this step. */
  hookPoints: HookPoint[];
  /** Gate to pause at after this step. */
  gate?: string;
}

/** Passes the result on as a new WorkEvent for another workflow. */
export interface Handoff {
  toWorkflow: string;
  /** Kind of the new event; for example a defect becomes a `ticket`. */
  emitKind: WorkEventKind;
  /** Most hand-offs allowed in one chain. Default 3. */
  hopLimit: number;
  when: 'always' | 'on_success' | 'on_gate_confirmed';
}

/** An ordered list of steps one routed event runs through, with optional gates and a hand-off. */
export interface Workflow {
  id: string;
  trigger: WorkflowTrigger;
  steps: WorkflowStepDefinition[];
  handoff?: Handoff;
}

/** Carried with an event along a chain. A workflow id already in `visited` means a cycle, and the hand-off is refused. */
export interface ChainState {
  correlationId: string;
  hops: number;
  hopLimit: number;
  visited: string[];
}

export type StepResult =
  | { status: 'done'; output: unknown; /** Extra fields for the step.finished event. Counts and labels only. */ eventPayload?: Record<string, unknown> }
  | { status: 'paused'; gateId: string }
  | { status: 'blocked'; reason: string }
  | { status: 'failed'; reason: string; /** Extra fields for the step.failed event. Counts and labels only. */ eventPayload?: Record<string, unknown> }
  | { status: 'skipped'; reason: string };

export interface StepInput {
  event: WorkEvent;
  chain: ChainState;
  /** Outputs of earlier steps, keyed by step id. */
  previous: Record<string, unknown>;
  signal?: AbortSignal;
}

/** The code behind one step id. */
export interface WorkflowStep {
  readonly id: string;
  run(input: StepInput): Promise<StepResult>;
}

/** One routing rule. Rules are read in order; the first match wins, and a rule with `default: true` must close the list. */
export interface RoutingRule {
  id: string;
  match: Partial<WorkflowTrigger> & { environment?: string; service?: string };
  workflow: string;
  default?: boolean;
}
