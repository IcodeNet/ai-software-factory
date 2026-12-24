import { generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Ed25519GrantAuthenticator, canonicalGrantBytes } from './aeep-grant-intake';
import { aeepSignerPublicKeyFromPem } from './aeep-signer-key';

const aeep = generateKeyPairSync('ed25519');
const publicPem = aeep.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const privatePem = aeep.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

describe('reading AEEP\'s public signing key from PEM text', () => {
  it('should read the public key AEEP exports, and the grant check built from it should accept AEEP\'s signature', async () => {
    const key = aeepSignerPublicKeyFromPem(publicPem);
    expect(key.type).toBe('public');
    expect(key.asymmetricKeyType).toBe('ed25519');
    const fields = { taskId: 'gw-task', fence: 2, issuedAtMs: 1_000_000 };
    const signature = signBytes(null, Buffer.from(canonicalGrantBytes(fields), 'utf8'), aeep.privateKey).toString('base64url');
    expect(await new Ed25519GrantAuthenticator(key).verify({ ...fields, signature })).toBe(true);
  });

  it('should read the key when the file has Windows line endings and blank lines around it', () => {
    expect(aeepSignerPublicKeyFromPem(`\n\n${publicPem.replace(/\n/g, '\r\n')}\n`).asymmetricKeyType).toBe('ed25519');
  });

  it('should refuse a private key, even though Node could derive its public half', () => {
    expect(() => aeepSignerPublicKeyFromPem(privatePem)).toThrow('expected exactly one PEM "PUBLIC KEY" block and nothing else');
  });

  it('should refuse a file that holds the public key and a private key together, in either order', () => {
    expect(() => aeepSignerPublicKeyFromPem(publicPem + privatePem)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
    expect(() => aeepSignerPublicKeyFromPem(privatePem + publicPem)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
  });

  it('should refuse two public-key blocks, and text before or after the block', () => {
    expect(() => aeepSignerPublicKeyFromPem(publicPem + publicPem)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
    expect(() => aeepSignerPublicKeyFromPem(`comment\n${publicPem}`)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
    expect(() => aeepSignerPublicKeyFromPem(`${publicPem}trailing`)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
  });

  it('should refuse a public key of another kind', () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ type: 'spki', format: 'pem' }).toString();
    expect(() => aeepSignerPublicKeyFromPem(other)).toThrow('the key is not an Ed25519 public key');
  });

  it('should refuse a well-shaped block whose contents are not a key, without repeating the text', () => {
    const broken = '-----BEGIN PUBLIC KEY-----\nAAAAinventedAAAA\n-----END PUBLIC KEY-----\n';
    expect(() => aeepSignerPublicKeyFromPem(broken)).toThrow('AEEP signing key: the PEM block is not a readable public key');
    expect(() => aeepSignerPublicKeyFromPem(broken)).not.toThrow('inventedAAAA');
  });

  it('should count the 4 KiB limit in UTF-8 bytes, so multibyte whitespace under 4,096 characters is still refused', () => {
    // U+3000 (ideographic space) is whitespace to the pattern and 3 bytes in UTF-8: 1,400 of them are 1,400 characters but 4,200 bytes.
    expect(() => aeepSignerPublicKeyFromPem(`${publicPem}${'\u3000'.repeat(1400)}`)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
    expect(aeepSignerPublicKeyFromPem(`${publicPem}${'\u3000'.repeat(100)}`).asymmetricKeyType).toBe('ed25519');
  });

  it('should refuse text that is not a string, is empty, or is longer than 4 KiB', () => {
    expect(() => aeepSignerPublicKeyFromPem(undefined)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
    expect(() => aeepSignerPublicKeyFromPem('')).toThrow('expected exactly one PEM "PUBLIC KEY" block');
    expect(() => aeepSignerPublicKeyFromPem(`${publicPem}${' '.repeat(4096)}`)).toThrow('expected exactly one PEM "PUBLIC KEY" block');
  });
});
