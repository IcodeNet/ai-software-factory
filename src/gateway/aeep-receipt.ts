import { createHash } from 'node:crypto';
import { AEEP_MAX_FENCE, type AeepDispatchReceipt, type AeepRevokedEffect, type AeepReservation, type AeepDispatchIdentity } from '../ledger/job-ledger';
import type { WorkItem } from '../ports/work-item';

// Wire contract v1: canonical property order and hashing must match AEEP.
// The receiver reconstructs identity from parsed JSON, never trusts supplied hashes.
type WorkOrderV1 = {
  schemaVersion: 1; taskId: string; repository: string; baseSha: string;
  workflow: 'ticket-to-pr'; item: WorkItem;
};
type ExecutionLease = Readonly<{ taskId: string; workerId: string; fence: number }>;
export type Dispatch = Readonly<{
  key: string; payloadSha256: string;
  order: Readonly<Omit<WorkOrderV1, 'item'> & { item: Readonly<WorkItem> }>;
  lease: ExecutionLease;
}>;
const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const sha = /^[a-f0-9]{40}$/i;
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected object');
  return value as Record<string, unknown>;
}
function bounded(value: unknown, name: string, limit: number): string {
  if (typeof value !== 'string' || value.length > limit || value.trim().length === 0)
    throw new Error('Invalid ' + name);
  return value;
}
function parseWorkOrder(input: unknown): WorkOrderV1 {
  const x = record(input);
  if (x.schemaVersion !== 1 || x.workflow !== 'ticket-to-pr') throw new Error('Unsupported work order');
  const repository = bounded(x.repository, 'repository', 200);
  const baseSha = bounded(x.baseSha, 'base SHA', 40).toLowerCase();
  if (!slug.test(repository) || !sha.test(baseSha) || repository.split('/').some(s => s === '.' || s === '..'))
    throw new Error('Invalid repository or base SHA');
  const item = record(x.item);
  const origin = item.origin === undefined ? undefined : bounded(item.origin, 'origin', 1000);
  if (origin !== undefined) {
    let url: URL;
    try { url = new URL(origin); } catch { throw new Error('Invalid origin'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
      throw new Error('Invalid origin');
  }
  return {
    schemaVersion: 1, taskId: bounded(x.taskId, 'task ID', 128), repository, baseSha,
    workflow: 'ticket-to-pr',
    item: {
      id: bounded(item.id, 'ticket ID', 128), title: bounded(item.title, 'title', 500),
      description: bounded(item.description, 'description', 20000),
      acceptanceCriteria: bounded(item.acceptanceCriteria, 'acceptance criteria', 20000),
      ...(origin === undefined ? {} : { origin })
    }
  };
}
function buildDispatch(input: unknown, lease: ExecutionLease): Dispatch {
  const order = parseWorkOrder(input);
  // The same two bounds as the ledger and the revocation check: a task id equal to its trimmed form, and a generation
  // no larger than AEEP_MAX_FENCE. Otherwise a dispatch could be reserved that no revocation could ever name.
  if (lease.taskId !== order.taskId || lease.taskId !== lease.taskId.trim() || typeof lease.workerId !== 'string' || !lease.workerId.trim() ||
      !Number.isSafeInteger(lease.fence) || lease.fence < 1 || lease.fence > AEEP_MAX_FENCE)
    throw new Error('Invalid execution lease');
  // Generation identity is independent of payload. A changed payload for the same
  // task/fence must conflict, not create a second external dispatch.
  const key = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', order.taskId, lease.fence])).digest('hex');
  const payloadSha256 = createHash('sha256').update(JSON.stringify(order)).digest('hex');
  return { key, payloadSha256, order, lease: { taskId: lease.taskId, workerId: lease.workerId, fence: lease.fence } };
}


export function parseAeepDispatch(input: unknown): Dispatch {
  const x = record(input);
  const lease = record(x.lease);
  const parsed = buildDispatch(x.order, {
    taskId: bounded(lease.taskId, 'task ID', 128),
    workerId: bounded(lease.workerId, 'worker ID', 256),
    fence: typeof lease.fence === 'number' ? lease.fence : NaN,
  });
  if (x.key !== parsed.key || x.payloadSha256 !== parsed.payloadSha256)
    throw new Error('Invalid dispatch identity');
  Object.freeze(parsed.order.item);
  Object.freeze(parsed.order);
  Object.freeze(parsed.lease);
  return Object.freeze(parsed);
}

export type ReceiptSelector = Readonly<{ kind: 'lookup' | 'status'; value: string }>;

/** Integration boundary. Proof comes from the authenticated transport, never request JSON.
 * The trusted implementation must check controller identity, repository policy, current
 * authoritative lease/fence, PAUSE and budget/capacity grants for reservation; reads must
 * be explicitly scoped to the requested receipt. No allow-all production implementation.
 */
export interface AeepReceiptAuthority<Proof> {
  permitsReservation(proof: Proof, request: Dispatch, signal?: AbortSignal): Promise<boolean>;
  permitsRead(proof: Proof, selector: ReceiptSelector, signal?: AbortSignal): Promise<boolean>;
}
export interface AeepReceiptLedger {
  reserveAeepDispatch(input: AeepDispatchIdentity): AeepReservation;
  lookupAeepDispatch(key: string): AeepDispatchReceipt | undefined;
  statusAeepDispatch(jobId: string): AeepDispatchReceipt | undefined;
}
export type ReserveResult = AeepReservation | { kind: 'denied' | 'invalid' | 'unavailable' };
export type ReadResult = { kind: 'observed'; receipt: AeepDispatchReceipt } | { kind: 'denied' | 'invalid' | 'unavailable' | 'not-found' };

const REVOKED_EFFECTS: ReadonlySet<AeepRevokedEffect> = new Set(['effect-may-be-in-flight', 'landed-and-bound', 'landed-after-settlement', 'did-not-land', 'closed-by-repair', 'cleared-by-operator']);
function cleanReceipt(receipt: AeepDispatchReceipt): AeepDispatchReceipt | undefined {
  if (!receipt || !/^[a-f0-9]{64}$/.test(receipt.dispatchKey) ||
      !/^[a-f0-9]{64}$/.test(receipt.payloadSha256) ||
      typeof receipt.jobId !== 'string' || !receipt.jobId.trim() || receipt.jobId.length > 256 ||
      receipt.state !== 'quarantined') return undefined;
  const number = receipt.pullRequestNumber;
  if (number !== undefined && !(Number.isSafeInteger(number) && number >= 1)) return undefined;
  const revokedEffect = receipt.revokedEffect;
  if (revokedEffect !== undefined && !REVOKED_EFFECTS.has(revokedEffect)) return undefined;
  return { dispatchKey: receipt.dispatchKey, payloadSha256: receipt.payloadSha256, jobId: receipt.jobId, state: receipt.state,
    ...(number === undefined ? {} : { pullRequestNumber: number }), ...(revokedEffect === undefined ? {} : { revokedEffect }) };
}

/** Inert reservation receiver only. No queueing or worker effects.
 * A reservation is not execution approval. A later real worker must separately
 * enforce authoritative fencing at every effect boundary, including recovery.
 */
export class AeepReceiptReceiver<Proof> {
  constructor(private readonly ledger: AeepReceiptLedger, private readonly authority: AeepReceiptAuthority<Proof>) {}

  async reserve(proof: Proof, input: unknown, signal?: AbortSignal): Promise<ReserveResult> {
    let dispatch: Dispatch;
    try { dispatch = parseAeepDispatch(input); } catch { return { kind: 'invalid' }; }
    try {
      if (signal?.aborted || await this.authority.permitsReservation(proof, dispatch, signal) !== true || signal?.aborted)
        return { kind: 'denied' };
      const result = this.ledger.reserveAeepDispatch({
        taskId: dispatch.lease.taskId, fence: dispatch.lease.fence,
        key: dispatch.key, payloadSha256: dispatch.payloadSha256,
      });
      if (result.kind === 'conflict') return { kind: 'conflict' };
      const receipt = cleanReceipt(result.receipt);
      if (!receipt || receipt.dispatchKey !== dispatch.key || receipt.payloadSha256 !== dispatch.payloadSha256)
        return { kind: 'unavailable' };
      return { kind: result.kind, receipt };
    } catch { return { kind: 'unavailable' }; }
  }

  async read(proof: Proof, kind: 'lookup' | 'status', value: unknown, signal?: AbortSignal): Promise<ReadResult> {
    if ((kind !== 'lookup' && kind !== 'status') || typeof value !== 'string' ||
        (kind === 'lookup' ? !/^[a-f0-9]{64}$/.test(value) : !value.trim() || value.length > 256))
      return { kind: 'invalid' };
    const selector = Object.freeze({ kind, value });
    try {
      if (signal?.aborted || await this.authority.permitsRead(proof, selector, signal) !== true || signal?.aborted)
        return { kind: 'denied' };
      const raw = kind === 'lookup' ? this.ledger.lookupAeepDispatch(value) : this.ledger.statusAeepDispatch(value);
      if (!raw) return { kind: 'not-found' }; // unresolved: never authorization to redispatch
      const receipt = cleanReceipt(raw);
      if (!receipt || (kind === 'lookup' ? receipt.dispatchKey !== value : receipt.jobId !== value))
        return { kind: 'unavailable' };
      return { kind: 'observed', receipt };
    } catch { return { kind: 'unavailable' }; }
  }
}
