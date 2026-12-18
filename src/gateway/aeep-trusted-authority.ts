import { createHash } from 'node:crypto';
import { secretsMatch } from '../lib/secret-compare';
import type { AeepReceiptAuthority, Dispatch, ReceiptSelector } from './aeep-receipt';

export type ControllerIdentity = Readonly<{ subject: string; workerId: string; expiresAt: number }>;
export interface ControllerIdentityVerifier {
  verify(credential: string, signal?: AbortSignal): Promise<ControllerIdentity | undefined>;
}
/** Source must use the existing pinned HQ authority and PostgreSQL fence observer.
 * Read grants are explicitly scoped to the selector and subject, not implied by reservation.
 * No caching, default allow, or authority sourced from the HTTP body. */
export interface ReceiptGrantSource {
  reservation(identity: ControllerIdentity, dispatch: Dispatch, signal?: AbortSignal): Promise<boolean>;
  read(identity: ControllerIdentity, selector: ReceiptSelector, signal?: AbortSignal): Promise<boolean>;
}
const id = (v: unknown): v is string => typeof v === 'string' && v.length <= 256 && v.trim().length > 0;
const digest = /^[a-f0-9]{64}$/;
const token = /^[A-Za-z0-9_-]{43,128}$/;

/** Offline opaque credential verifier for a separately provisioned, high-entropy
 * credential. Only its SHA-256 digest is configured; no credentials are minted here.
 * Production identity provisioning/rotation remains an owner-controlled integration. */
export class PinnedControllerVerifier implements ControllerIdentityVerifier {
  private readonly config: Readonly<ControllerIdentity & { credentialDigest: string }>;
  constructor(config: ControllerIdentity & { credentialDigest: string }, private readonly clock = Date.now) {
    if (!id(config.subject) || !id(config.workerId) || !Number.isSafeInteger(config.expiresAt) ||
        config.expiresAt <= clock() || !digest.test(config.credentialDigest)) throw new Error('Invalid controller configuration');
    this.config = Object.freeze({ ...config });
  }
  async verify(credential: string, signal?: AbortSignal): Promise<ControllerIdentity | undefined> {
    if (signal?.aborted || !token.test(credential) || this.config.expiresAt <= this.clock()) return undefined;
    const presented = createHash('sha256').update(credential, 'utf8').digest('hex');
    if (!secretsMatch(presented, this.config.credentialDigest)) return undefined;
    return Object.freeze({ subject: this.config.subject, workerId: this.config.workerId, expiresAt: this.config.expiresAt });
  }
}

// Proof is an opaque in-process capability, not a serializable JWT or input DTO.
export type ControllerProof = Readonly<object>;
export class TrustedReceiptAuthority implements AeepReceiptAuthority<ControllerProof> {
  private readonly issued = new WeakMap<ControllerProof, ControllerIdentity>();
  constructor(private readonly verifier: ControllerIdentityVerifier, private readonly grants: ReceiptGrantSource,
    private readonly clock = Date.now, private readonly proofTtlMs = 5000) {
    if (!Number.isSafeInteger(proofTtlMs) || proofTtlMs < 1 || proofTtlMs > 30000) throw new Error('Invalid proof lifetime');
  }

  authenticate = async (credential: string, signal: AbortSignal): Promise<ControllerProof | undefined> => {
    if (signal.aborted || typeof credential !== 'string' || credential.length < 1 || credential.length > 8192) return undefined;
    const started = this.clock();
    try {
      const identity = await this.verifier.verify(credential, signal);
      const now = this.clock();
      if (signal.aborted || !identity || !id(identity.subject) || !id(identity.workerId) ||
          !Number.isSafeInteger(identity.expiresAt) || !Number.isSafeInteger(now) || now < started ||
          Math.min(identity.expiresAt, started + this.proofTtlMs) <= now) return undefined;
      const proof = Object.freeze({});
      this.issued.set(proof, Object.freeze({ subject: identity.subject, workerId: identity.workerId,
        expiresAt: Math.min(identity.expiresAt, started + this.proofTtlMs) }));
      return proof;
    } catch { return undefined; }
  };

  private current(proof: ControllerProof, signal?: AbortSignal): ControllerIdentity | undefined {
    const identity = this.issued.get(proof);
    return !signal?.aborted && identity && this.clock() < identity.expiresAt ? identity : undefined;
  }

  async permitsReservation(proof: ControllerProof, dispatch: Dispatch, signal?: AbortSignal): Promise<boolean> {
    const identity = this.current(proof, signal);
    if (!identity || identity.workerId !== dispatch.lease.workerId) return false;
    try {
      return await this.grants.reservation(identity, dispatch, signal) === true && this.current(proof, signal) === identity;
    } catch { return false; }
  }

  async permitsRead(proof: ControllerProof, selector: ReceiptSelector, signal?: AbortSignal): Promise<boolean> {
    const identity = this.current(proof, signal);
    if (!identity || (selector.kind === 'lookup' ? !digest.test(selector.value) :
        selector.kind !== 'status' || !id(selector.value))) return false;
    try {
      return await this.grants.read(identity, selector, signal) === true && this.current(proof, signal) === identity;
    } catch { return false; }
  }
}
