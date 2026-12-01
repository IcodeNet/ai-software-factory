import { z } from 'zod';

/**
 * Human gate port. A workflow stops at a gate, saves its state, and resumes only after a named human decides.
 * Every decision writes one AuditEntry that is never edited or deleted.
 */
export type GateDecisionKind = 'approve' | 'edit' | 'reject' | 'add';

/** Saved states. `open` waits for decisions; `confirmed` means a named human gave the final yes. */
export const GATE_STATES = ['open', 'decided', 'confirmed', 'rejected', 'expired', 'cancelled'] as const;

export type GateState = (typeof GATE_STATES)[number];

/** One thing a human reviews: a signal, a scored risk, a ticket draft, a fix proposal. */
export interface GateItem<T = unknown> {
  id: string;
  /** What the item is, for example `ticket-draft`; picks the review view. */
  type: string;
  /** Redacted content shown to the reviewer. */
  payload: T;
  /** SHA-256 of the canonical JSON payload, used for the audit before and after hashes. */
  hash: string;
  /** `human` for items a reviewer added. */
  origin: 'workflow' | 'human';
}

export type GateDecision<T = unknown> =
  | { kind: 'approve'; itemId: string; reason?: string }
  | { kind: 'edit'; itemId: string; payload: T; reason: string }
  | { kind: 'reject'; itemId: string; reason: string }
  | { kind: 'add'; payload: T; reason: string };

/** Rejects many items with one reason; written as one audit entry per item. */
export interface BatchReject {
  kind: 'batch_reject';
  itemIds: string[];
  reason: string;
}

export interface GatePolicy {
  /** Role the decider must hold, for example `delivery-lead`. Checked in code against the authenticated identity. */
  requiredApproverRole: string;
  /** The gate expires after this many hours without final confirmation. An expired gate does nothing. */
  expiresAfterHours: number;
  /** When true, the person who confirms must differ from anyone who edited. */
  requireSecondPerson: boolean;
}

export interface Gate<T = unknown> {
  id: string;
  workflowId: string;
  stepId: string;
  correlationId: string;
  state: GateState;
  policy: GatePolicy;
  items: GateItem<T>[];
  openedAt: string;
  expiresAt: string;
  /** Set when state becomes `confirmed`. */
  confirmedBy?: string;
  confirmedAt?: string;
}

/** The person acting. `id` comes from authentication, never from the request body. */
export interface Approver {
  id: string;
  displayName: string;
  roles: string[];
}

/** `confirm` and `expire` are gate-level entries; their itemId is the gate id. */
export type AuditDecision = GateDecisionKind | 'confirm' | 'expire';

export interface AuditEntry {
  /** Approver id, or `system` for expiry. */
  who: string;
  /** ISO-8601. */
  when: string;
  gateId: string;
  itemId: string;
  /** Empty for an `add`, which has no before. */
  beforeHash: string;
  /** Equals beforeHash for approve and reject. */
  afterHash: string;
  decision: AuditDecision;
  reason: string;
}

export const auditEntrySchema = z.object({
  who: z.string().min(1),
  when: z.iso.datetime(),
  gateId: z.string().min(1),
  itemId: z.string().min(1),
  beforeHash: z.string(),
  afterHash: z.string(),
  decision: z.enum(['approve', 'edit', 'reject', 'add', 'confirm', 'expire']),
  reason: z.string(),
});

export interface GatePort {
  readonly id: string;
  open<T>(gate: Omit<Gate<T>, 'state' | 'openedAt' | 'expiresAt'>): Promise<Gate<T>>;
  get<T>(gateId: string): Promise<Gate<T> | undefined>;
  decide<T>(gateId: string, approver: Approver, decision: GateDecision<T> | BatchReject): Promise<Gate<T>>;
  /** The explicit final yes. Fails unless every item has a decision and the approver holds the required role. */
  confirm<T>(gateId: string, approver: Approver): Promise<Gate<T>>;
  audit(gateId: string): Promise<AuditEntry[]>;
}

/** Missing role, expired gate or illegal state change. Callers must stop, never fall through to the next step. */
export class GateRefusedError extends Error {
  constructor(
    readonly gateId: string,
    reason: string,
  ) {
    super(`gate ${gateId} refused: ${reason}`);
    this.name = 'GateRefusedError';
  }
}
