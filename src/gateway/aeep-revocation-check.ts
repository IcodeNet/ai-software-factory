import type { KeyObject } from 'node:crypto';
import { copyEd25519PublicKey, verifyEd25519Base64url } from './aeep-ed25519';
import { canonicalRevocationBytes, type AeepRevocationAuthenticator, type AeepRevocationMessage } from './aeep-pr-gateway';

/**
 * The real revocation signature check (issue #105, item "Revocation route"), matching AEEP's sender (IcodeNet/icode-aeep,
 * `FactoryInboundSender.sendRevocation` with `ed25519Signer`): an Ed25519 signature over the UTF-8 bytes of
 * {@link canonicalRevocationBytes}, sent as unpadded base64url in `signature`. AEEP signs grants and revocations with the
 * same controller-role key, so the host builds this check from the same public key as `Ed25519GrantAuthenticator`
 * (read with `aeepSignerPublicKeyFromPem`). The `aeep-revocation-v1` tag in the signed text keeps a grant's signature
 * from passing as a revocation, and the nonce and issue time are signed, so neither can be changed or replayed under a
 * new date. The key rules are the grant check's: only a real Node.js Ed25519 public `KeyObject` is accepted at start-up,
 * and the check keeps its own copy in a private field, so altering the object passed in changes nothing later.
 */
export class Ed25519RevocationAuthenticator implements AeepRevocationAuthenticator {
  readonly #publicKey: KeyObject;

  constructor(publicKey: KeyObject) {
    this.#publicKey = copyEd25519PublicKey(publicKey, 'The revocation check needs an Ed25519 public key');
  }

  /** Synchronous, so the signal is honoured only before it starts: an aborted request is not checked. */
  async verify(message: AeepRevocationMessage, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    try {
      if (typeof message?.signature !== 'string') return false;
      return verifyEd25519Base64url(canonicalRevocationBytes({ taskId: message.taskId, fence: message.fence, nonce: message.nonce,
        issuedAtMs: message.issuedAtMs }), message.signature, this.#publicKey);
    } catch { return false; }
  }
}
