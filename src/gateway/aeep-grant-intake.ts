import { KeyObject, createPublicKey, generateKeyPairSync, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import { types } from 'node:util';
import { AEEP_REVOCATION_MAX_SKEW_MS, systemGatewayClock, type GatewayClock } from './aeep-pr-gateway';
import { AEEP_MAX_FENCE, type SqliteJobLedger } from '../ledger/job-ledger';

/**
 * Authenticated intake of AEEP's lease grants (ADR 0139 Decision 3, "Fence"). A grant tells the gateway that AEEP has
 * given generation N of a task to a worker. Recording it raises the highest generation the ledger has seen, so the fence
 * check in `startAeepPrEffect`, and the fence read before every later call, refuse any older generation from then on,
 * instead of only once the newer generation's own dispatch starts. It makes no code-host call and holds no credential.
 * The inbound route (`src/gateway/aeep-inbound-http.ts`) carries grants to it, mounted only behind the switch.
 */

/** How far a grant's timestamp may differ from the gateway clock, in either direction (5 minutes). The same design
 * default as revocation, so one clock tolerance covers both inbound AEEP messages. */
export const AEEP_GRANT_MAX_SKEW_MS = AEEP_REVOCATION_MAX_SKEW_MS;

/**
 * A grant message from AEEP. The signature covers every other field (see {@link canonicalGrantBytes}). There is no
 * nonce: the ledger only ever raises the generation, so a replayed grant either records the generation it already
 * holds or is refused as stale or revoked. A replay can never lower the fence or clear a revocation.
 */
export interface AeepGrantMessage {
  taskId: string;
  fence: number;
  issuedAtMs: number;
  signature: string;
}

/** The exact text a signer and the check must both use. The `aeep-grant-v1` tag differs from the revocation tag, so a
 * revocation's signature can never be presented as a grant. */
export function canonicalGrantBytes(message: Omit<AeepGrantMessage, 'signature'>): string {
  return JSON.stringify(['aeep-grant-v1', message.taskId, message.fence, message.issuedAtMs]);
}

/** The message's own signature check, behind an interface. {@link Ed25519GrantAuthenticator} is the real one; the host
 * gives it AEEP's public key. Any other check must compare a secret in constant time (`secretsMatch` in
 * `src/lib/secret-compare.ts`) or use a signature scheme. */
export interface AeepGrantAuthenticator {
  /** `signal` is the inbound request's abort signal; a check that waits on anything must stop when it aborts. */
  verify(message: AeepGrantMessage, signal?: AbortSignal): Promise<boolean>;
}

/** An Ed25519 signature is 64 bytes, which is exactly 86 base64url characters with no padding. */
const ED25519_SIGNATURE_BASE64URL = /^[A-Za-z0-9_-]{86}$/;

/** Node's own `type` getter and its own `export` for public keys, taken once when this file loads. The check calls
 * these on the key rather than whatever the key object offers, because a real key can carry its own `type` or
 * `export` property, or sit on a subclass that overrides them. Node does not export its public-key class, so its
 * `export` is read from a throwaway Ed25519 public key made here (it is never used for anything else). */
const nodeKeyType = Object.getOwnPropertyDescriptor(KeyObject.prototype, 'type')?.get;
const nodePublicKeyExport: unknown = Object.getPrototypeOf(generateKeyPairSync('ed25519').publicKey)?.export;

/** True only for a real Node.js `KeyObject` holding an Ed25519 public key. `instanceof`, the `type` fields and even
 * `export` can be faked (an object made from `KeyObject.prototype`, a proxy, a key with its own `type` or `export`, or
 * a subclass that overrides them), so the check asks Node whether this is a real key object, refuses proxies, reads
 * the key's type with Node's own getter, and exports the key with Node's own method as a JWK (JSON Web Key): `kty`
 * 'OKP' (octet key pair, the JWK key type for Ed25519 and X25519 keys) with `crv` 'Ed25519' is an Ed25519 key, and
 * no `d` field means it holds no private part. Anything that throws on the way (a DSA key, for example, cannot be
 * exported as a JWK) counts as no. */
function isEd25519PublicKey(key: unknown): boolean {
  try {
    if (!types.isKeyObject(key) || types.isProxy(key)) return false;
    if (typeof nodeKeyType !== 'function' || typeof nodePublicKeyExport !== 'function') return false;
    if (Reflect.apply(nodeKeyType, key, []) !== 'public') return false;
    const jwk = Reflect.apply(nodePublicKeyExport, key, [{ format: 'jwk' }]) as { kty?: unknown; crv?: unknown; d?: unknown };
    return jwk.kty === 'OKP' && jwk.crv === 'Ed25519' && jwk.d === undefined;
  } catch { return false; }
}

/**
 * The real grant signature check, matching AEEP's sender (IcodeNet/icode-aeep, `ed25519Signer` in
 * `src/host/factory-sender-wiring.ts` and `canonicalGrantBytes` in `src/execution/factory-inbound-sender.ts`): an
 * Ed25519 signature over the UTF-8 bytes of {@link canonicalGrantBytes}, sent as unpadded base64url in `signature`.
 *
 * It holds only AEEP's public key, which is not a secret: the private key stays with AEEP's controller role. The host
 * supplies the key (owed: where the trial host reads it from). Only the strict form is accepted: exactly 86 base64url
 * characters that decode to 64 bytes and encode back to the same text, so no padded, standard-alphabet or otherwise
 * altered copy of a valid signature is let through. A key that is not an Ed25519 public key is refused when the check
 * is built, so a private key, or a key of another kind, can never be configured by mistake. The key must be a real
 * Node.js `KeyObject`, and its type and kind are read with Node's own getter and export method: anything that only
 * imitates a key (copied fields, the `KeyObject` prototype, a proxy, or a key with its own `type` or `export`) is
 * refused at start-up too, because it would otherwise build, refuse every grant, and the 401 Unauthorized answers
 * would stop AEEP's sender.
 */
export class Ed25519GrantAuthenticator implements AeepGrantAuthenticator {
  /** A fresh key made from Node's own export of the key passed in, so nothing about that object (its prototype, or
   * its own `type`, which Node 22's `crypto.verify` reads from the object itself) can change how grants are checked
   * after start-up. It is a JavaScript private field (`#`), not a TypeScript `private` one: TypeScript's `private` is
   * only checked when the code is compiled, so other code could still read or replace that copy at run time, and on
   * Node 22 setting the copy's own `type` to 'secret' would make every grant refused. A `#` field cannot be reached
   * from outside the class at all. */
  readonly #publicKey: KeyObject;

  constructor(publicKey: KeyObject) {
    if (!isEd25519PublicKey(publicKey)) throw new Error('The grant check needs an Ed25519 public key');
    const jwk = Reflect.apply(nodePublicKeyExport as (options: { format: 'jwk' }) => JsonWebKey, publicKey, [{ format: 'jwk' }]);
    this.#publicKey = createPublicKey({ key: jwk, format: 'jwk' });
  }

  /** The check itself is synchronous, so the signal is honoured only before it starts: an aborted request is not checked. */
  async verify(message: AeepGrantMessage, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    try {
      const signature = message?.signature;
      if (typeof signature !== 'string' || !ED25519_SIGNATURE_BASE64URL.test(signature)) return false;
      const bytes = Buffer.from(signature, 'base64url');
      if (bytes.length !== 64 || bytes.toString('base64url') !== signature) return false;
      const signed = Buffer.from(canonicalGrantBytes({ taskId: message.taskId, fence: message.fence, issuedAtMs: message.issuedAtMs }), 'utf8');
      return verifySignature(null, signed, this.#publicKey, bytes) === true;
    } catch { return false; }
  }
}

/**
 * `recorded`: the ledger now holds this generation as the highest seen, either newly or already. `refused`: the
 * ledger already holds a higher generation (`stale-grant`) or a revocation that covers this one (`revoked`), and
 * nothing changed. `unavailable` is not a record: AEEP must treat the grant as unseen and send it again.
 */
export type AeepGrantResponse =
  | { status: 'recorded' }
  | { status: 'refused'; reason: 'stale-grant' | 'revoked' }
  | { status: 'rejected'; reason: 'unauthenticated' | 'invalid' | 'stale-message' }
  | { status: 'unavailable' };

export class AeepGrantIntakeCore {
  constructor(
    private readonly ledger: Pick<SqliteJobLedger, 'observeAeepGrant'>,
    private readonly authenticator: AeepGrantAuthenticator,
    private readonly clock: GatewayClock = systemGatewayClock,
  ) {}

  /** `signal` is the inbound request's: once it aborts, the caller has been answered `unavailable`, so the check is not
   * started and nothing is recorded. AEEP sends the grant again. */
  async observe(message: AeepGrantMessage, signal?: AbortSignal): Promise<AeepGrantResponse> {
    const shaped = typeof message?.taskId === 'string' && message.taskId.trim() !== '' && message.taskId.length <= 128 &&
      message.taskId === message.taskId.trim() && Number.isSafeInteger(message.fence) && message.fence >= 1 &&
      message.fence <= AEEP_MAX_FENCE && Number.isSafeInteger(message.issuedAtMs) && typeof message.signature === 'string';
    if (!shaped) return { status: 'rejected', reason: 'invalid' };
    if (signal?.aborted) return { status: 'unavailable' };
    let authentic = false;
    try { authentic = await this.authenticator.verify(message, signal) === true; } catch { authentic = false; }
    if (signal?.aborted) return { status: 'unavailable' };
    if (!authentic) return { status: 'rejected', reason: 'unauthenticated' };
    // A clock that throws is an outage, not a record, so AEEP sends the grant again.
    let now: number;
    try { now = this.clock.nowMs(); } catch { return { status: 'unavailable' }; }
    // Written as "not within" so a clock reading that is not a number (NaN) fails closed, never open.
    const skewMs = Math.abs(now - message.issuedAtMs);
    if (!(skewMs <= AEEP_GRANT_MAX_SKEW_MS)) return { status: 'rejected', reason: 'stale-message' };
    let status: ReturnType<SqliteJobLedger['observeAeepGrant']>;
    try { status = this.ledger.observeAeepGrant(message.taskId, message.fence); } catch { return { status: 'unavailable' }; }
    if (status === 'ok') return { status: 'recorded' };
    if (status === 'stale') return { status: 'refused', reason: 'stale-grant' };
    if (status === 'revoked') return { status: 'refused', reason: 'revoked' };
    // Positive check: an answer the ledger is not known to give is not a record.
    return { status: 'unavailable' };
  }
}
