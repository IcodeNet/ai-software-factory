import { KeyObject, createPublicKey, generateKeyPairSync, verify as verifySignature, type JsonWebKey } from 'node:crypto';
import { types } from 'node:util';

/**
 * The Ed25519 parts that AEEP's two signed messages share: the grant check (`Ed25519GrantAuthenticator` in
 * `aeep-grant-intake.ts`) and the revocation check (`Ed25519RevocationAuthenticator` in `aeep-revocation-check.ts`).
 * AEEP's sender signs both with the same controller-role key (IcodeNet/icode-aeep, `ed25519Signer`), each over its own
 * tagged canonical text, so one public key serves both checks and neither signature can pass as the other.
 */

/** An Ed25519 signature is 64 bytes, which is exactly 86 base64url characters with no padding. */
const ED25519_SIGNATURE_BASE64URL = /^[A-Za-z0-9_-]{86}$/;

/** Node's own `type` getter and its own `export` for public keys, taken once when this file loads. The checks call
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

/** A fresh Ed25519 public key made from Node's own export of `key`, so nothing about the object passed in (its
 * prototype, or its own `type`, which Node 22's `crypto.verify` reads from the object itself) can change a check after
 * start-up. Throws `refusal` for anything that is not a real Ed25519 public key. */
export function copyEd25519PublicKey(key: unknown, refusal: string): KeyObject {
  if (!isEd25519PublicKey(key)) throw new Error(refusal);
  const jwk = Reflect.apply(nodePublicKeyExport as (options: { format: 'jwk' }) => JsonWebKey, key as KeyObject, [{ format: 'jwk' }]);
  return createPublicKey({ key: jwk, format: 'jwk' });
}

/** Checks an Ed25519 signature over the UTF-8 bytes of `signedText`. Only the strict form passes: exactly 86 base64url
 * characters that decode to 64 bytes and encode back to the same text, so no padded, standard-alphabet or otherwise
 * altered copy of a valid signature is let through. Throws only if `key` is unusable; callers wrap it and answer no. */
export function verifyEd25519Base64url(signedText: string, signature: unknown, key: KeyObject): boolean {
  if (typeof signature !== 'string' || !ED25519_SIGNATURE_BASE64URL.test(signature)) return false;
  const bytes = Buffer.from(signature, 'base64url');
  if (bytes.length !== 64 || bytes.toString('base64url') !== signature) return false;
  return verifySignature(null, Buffer.from(signedText, 'utf8'), key, bytes) === true;
}
