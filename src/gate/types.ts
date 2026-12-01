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
}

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
}

export class GateNotFoundError extends Error {
  constructor(readonly gateId: string) {
    super(`gate ${gateId} not found`);
    this.name = 'GateNotFoundError';
  }
}
