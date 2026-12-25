import type { Approver, AuditEntry, BatchReject, Gate, GateDecision, GatePort, GateState } from '../ports/gate';
import type { RedactedWorkEvent } from '../ports/work-event';

/** Role the shared approve token grants, and the role the shipped workflows ask for. */
export const GATE_APPROVER_ROLE = 'gate-approver';

/** States a human can still act on. */
export const PENDING_STATES: readonly GateState[] = ['open', 'decided'];

/** What a paused run needs to carry on later: the redacted event and the outputs of the steps before the gate. */
export interface ResumePoint {
  workflowId: string;
  stepId: string;
  event: RedactedWorkEvent;
  previous: Record<string, unknown>;
  /** The ticket, masked with the rest of the point when stored; only the plan gate keeps it (ADR 0130). */
  workItem?: { id: string; title: string; description: string; acceptanceCriteria: string; origin?: string };
  /** The plan gate's round: change requests used, the limit, and planner attempts per round. Server-side only (ADR 0130). */
  plan?: { revision: number; maxRevisions: number; maxAttempts: number };
  /** The id of the run that paused here, so an expiry can finish that run's events (ADR 0130). */
  runId?: string;
}

/** Item types whose gate holds exactly one item: a reviewer edits it, and an `add` is refused. */
export const SINGLE_ITEM_TYPES: readonly string[] = ['work-plan'];

export interface OpenOptions {
  resume?: ResumePoint;
}

export type OpenGateInput<T> = Omit<Gate<T>, 'state' | 'openedAt' | 'expiresAt'>;

/** The SQLite store adds listing, expiry and resume bookkeeping on top of the port. */
export interface GateStore extends GatePort {
  open<T>(gate: OpenGateInput<T>, options?: OpenOptions): Promise<Gate<T>>;
  decide<T>(gateId: string, approver: Approver, decision: GateDecision<T> | BatchReject): Promise<Gate<T>>;
  listPending(): Promise<Gate[]>;
  /** Moves every overdue open or decided gate to `expired`; returns their ids. */
  expireDue(): Promise<string[]>;
  auditLog(): Promise<AuditEntry[]>;
  resumePoint(gateId: string): Promise<ResumePoint | undefined>;
  /** True exactly once per confirmed gate, so two callers cannot both resume the same run. */
  claimResume(gateId: string): Promise<boolean>;
  /** True once the resume or revision claim of a gate was taken, whether or not its job is still in the job ledger. */
  wasResumed(gateId: string): Promise<boolean>;
  /** True exactly once per rejected gate, so a request for changes re-plans once (ADR 0130). Shares the resume column: a gate ends confirmed or rejected, never both. */
  claimRevision(gateId: string): Promise<boolean>;
  /** The newest gate a workflow step opened for one correlation id, with lazy expiry applied; undefined when there is none. */
  latestFor(workflowId: string, stepId: string, correlationId: string): Promise<Gate | undefined>;
}

export class GateNotFoundError extends Error {
  constructor(readonly gateId: string) {
    super(`gate ${gateId} not found`);
    this.name = 'GateNotFoundError';
  }
}
