import { KeyObject, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { canonicalGrantBytes } from './aeep-grant-intake';
import { canonicalRevocationBytes, type AeepRevocationMessage } from './aeep-pr-gateway';
import { Ed25519RevocationAuthenticator } from './aeep-revocation-check';

const aeepSign = (privateKey: KeyObject, canonical: string) => signBytes(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url');

describe('the Ed25519 revocation signature check, matching AEEP\'s sender', () => {
  const aeep = generateKeyPairSync('ed25519');
  const check = new Ed25519RevocationAuthenticator(aeep.publicKey);
  const fields = { taskId: 'gw-task', fence: 1, nonce: 'nonce-1', issuedAtMs: 1_000_000 };
  const signed = (over: Partial<AeepRevocationMessage> = {}): AeepRevocationMessage =>
    ({ ...fields, signature: aeepSign(aeep.privateKey, canonicalRevocationBytes(fields)), ...over });

  it('should accept a revocation signed the way AEEP signs it', async () => {
    expect(await check.verify(signed())).toBe(true);
  });

  it('should reject a revocation whose task, generation, nonce or issue time was changed after signing', async () => {
    expect(await check.verify(signed({ taskId: 'other-task' }))).toBe(false);
    expect(await check.verify(signed({ fence: 2 }))).toBe(false);
    expect(await check.verify(signed({ nonce: 'nonce-2' }))).toBe(false);
    expect(await check.verify(signed({ issuedAtMs: 1_000_001 }))).toBe(false);
  });

  it('should reject a revocation signed by another key', async () => {
    const other = generateKeyPairSync('ed25519');
    expect(await check.verify(signed({ signature: aeepSign(other.privateKey, canonicalRevocationBytes(fields)) }))).toBe(false);
  });

  it('should reject a grant signature from the same key presented as a revocation', async () => {
    const grant = aeepSign(aeep.privateKey, canonicalGrantBytes({ taskId: 'gw-task', fence: 1, issuedAtMs: 1_000_000 }));
    expect(await check.verify(signed({ signature: grant }))).toBe(false);
  });

  it('should reject a padded, standard base64 or truncated copy of a valid signature', async () => {
    const good = signed().signature;
    expect(await check.verify(signed({ signature: `${good}==` }))).toBe(false);
    expect(await check.verify(signed({ signature: Buffer.from(good, 'base64url').toString('base64') }))).toBe(false);
    expect(await check.verify(signed({ signature: good.slice(0, 85) }))).toBe(false);
  });

  it('should reject, not throw, when the signature is not a string or the signed text cannot be built', async () => {
    expect(await check.verify(signed({ signature: 42 as unknown as string }))).toBe(false);
    await expect(check.verify(signed({ fence: 1n as unknown as number }))).resolves.toBe(false);
    await expect(check.verify(undefined as unknown as AeepRevocationMessage)).resolves.toBe(false);
  });

  it('should refuse, without checking, a request whose signal has already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    expect(await check.verify(signed(), controller.signal)).toBe(false);
  });

  it('should refuse to be built with a private key, another kind of key or a look-alike', () => {
    expect(() => new Ed25519RevocationAuthenticator(aeep.privateKey)).toThrow('The revocation check needs an Ed25519 public key');
    expect(() => new Ed25519RevocationAuthenticator(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)).toThrow('Ed25519 public key');
    expect(() => new Ed25519RevocationAuthenticator({ type: 'public', asymmetricKeyType: 'ed25519' } as unknown as KeyObject)).toThrow('Ed25519 public key');
    expect(() => new Ed25519RevocationAuthenticator(undefined as unknown as KeyObject)).toThrow('Ed25519 public key');
  });

  it('should keep accepting good revocations when the key passed in is altered after start-up, and hold no reachable key', async () => {
    const pair = generateKeyPairSync('ed25519');
    const auth = new Ed25519RevocationAuthenticator(pair.publicKey);
    Object.defineProperty(pair.publicKey, 'type', { value: 'secret' });
    const message = { ...fields, signature: aeepSign(pair.privateKey, canonicalRevocationBytes(fields)) };
    expect(Object.getOwnPropertyNames(auth)).toEqual([]);
    expect(await auth.verify(message)).toBe(true);
    expect(await auth.verify({ ...message, nonce: 'nonce-2' })).toBe(false);
  });
});
