import { createPublicKey, type KeyObject } from 'node:crypto';

/**
 * Where the gateway gets AEEP's public signing key (issue #105, item "Grant intake wired to AEEP"). The host reads the
 * key as PEM text (the `-----BEGIN PUBLIC KEY-----` form that `openssl pkey -pubout` and Node's
 * `publicKey.export({ type: 'spki', format: 'pem' })` write) from a file it names, and passes the text here. The key is
 * not a secret, so the file needs no protection beyond being writable only by the operator.
 *
 * Node's `createPublicKey` also accepts a private key and quietly derives its public half. This reader refuses that:
 * the text must be exactly one public-key block and nothing else, so a private key copied to the gateway by mistake
 * stops start-up instead of sitting on the gateway's disk unnoticed. An error never repeats the text it was given.
 */

/** A public Ed25519 key in PEM is about 113 bytes; 4 KiB (4,096 bytes of UTF-8) leaves room for line endings and blank lines.
 * Counted in bytes, not string length, because the whitespace allowed around the block may be multibyte. */
const MAX_PEM_BYTES = 4096;
const PUBLIC_KEY_PEM = /^\s*-----BEGIN PUBLIC KEY-----\r?\n(?:[A-Za-z0-9+/=]{1,76}\r?\n){1,40}-----END PUBLIC KEY-----\s*$/;

/** Reads AEEP's Ed25519 public key from PEM text. Throws, without echoing the text, for anything else. */
export function aeepSignerPublicKeyFromPem(text: unknown): KeyObject {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_PEM_BYTES || !PUBLIC_KEY_PEM.test(text))
    throw new Error('AEEP signing key: expected exactly one PEM "PUBLIC KEY" block and nothing else');
  let key: KeyObject;
  try { key = createPublicKey({ key: text, format: 'pem' }); } catch {
    throw new Error('AEEP signing key: the PEM block is not a readable public key');
  }
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') throw new Error('AEEP signing key: the key is not an Ed25519 public key');
  return key;
}
