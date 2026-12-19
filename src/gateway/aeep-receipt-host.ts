import { AeepReceiptReceiver, type AeepReceiptLedger } from './aeep-receipt';
import { createAeepReceiptRouter } from './aeep-receipt-http';
import { TrustedReceiptAuthority, type ControllerIdentityVerifier, type ReceiptGrantSource } from './aeep-trusted-authority';

export interface AeepReceiptHostOptions {
  ledger: AeepReceiptLedger;
  verifier: ControllerIdentityVerifier;
  grants: ReceiptGrantSource;
  timeoutMs: number;
  maxPendingOperations: number;
}

/** Compose only inert receipt operations. The approved embedding host owns the ledger,
 * credential lifecycle, scoped HQ/PostgreSQL grants, transport security and server limits.
 * No listener, effect adapter, background worker or default authorisation is created here. */
export function createAeepReceiptHost(options: AeepReceiptHostOptions) {
  if (!Number.isSafeInteger(options.maxPendingOperations) || options.maxPendingOperations < 1 ||
      options.maxPendingOperations > 64 || !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 1 || options.timeoutMs > 30_000)
    throw new Error('Invalid receipt host limits');
  const capacity = options.maxPendingOperations;
  const authority = new TrustedReceiptAuthority(options.verifier, options.grants, Date.now, options.timeoutMs);
  const receiver = new AeepReceiptReceiver(options.ledger, authority);
  let pending = 0;
  // A timed-out response does not release capacity while its underlying operation is still running.
  // A non-cooperative dependency can exhaust capacity; the host must stop/reconcile, not bypass it.
  async function bounded<T>(signal: AbortSignal | undefined, run: () => Promise<T>): Promise<T> {
    if (signal?.aborted || pending >= capacity) throw new Error('Receipt host unavailable');
    pending += 1;
    try { return await run(); } finally { pending -= 1; }
  }
  return createAeepReceiptRouter({
    timeoutMs: options.timeoutMs,
    authenticate: (credential, signal) => bounded(signal, () => authority.authenticate(credential, signal)),
    receiver: {
      reserve: (proof, input, signal) => bounded(signal, () => receiver.reserve(proof, input, signal)),
      read: (proof, kind, value, signal) => bounded(signal, () => receiver.read(proof, kind, value, signal)),
    },
  });
}

