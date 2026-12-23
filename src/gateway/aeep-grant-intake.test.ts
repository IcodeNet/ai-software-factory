import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { KeyObject, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AEEP_GRANT_MAX_SKEW_MS, AeepGrantIntakeCore, Ed25519GrantAuthenticator, canonicalGrantBytes, type AeepGrantMessage } from './aeep-grant-intake';
import { AeepPrGateway, canonicalRevocationBytes, type AeepEffectPort, type AeepEffectStep } from './aeep-pr-gateway';
import { FakeClock, makeDispatch, sha } from './__mocks__/makeMockAeepGateway.mock';
import { AEEP_MAX_FENCE, SqliteJobLedger } from '../ledger/job-ledger';

const commit = 'b'.repeat(40);
const key = 'fake-test-key';
const sign = (m: Omit<AeepGrantMessage, 'signature'>) => sha(key + canonicalGrantBytes(m));
const authenticator = { verify: async (m: AeepGrantMessage) => m.signature === sign(m) };

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dbFile = () => { const d = mkdtempSync(path.join(tmpdir(), 'aeep-grant-')); dirs.push(d); return path.join(d, 'ledger.db'); };

/** A ledger with generation 1 of `gw-task` reserved, a gateway over it, and a grant intake on the same ledger and clock. */
function setup(file = ':memory:') {
  const dispatch = makeDispatch('gw-task', 1);
  const ledger = new SqliteJobLedger(file, { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: 'gw-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const clock = new FakeClock();
  const call = vi.fn(async (_step: AeepEffectStep) => {});
  const effect: AeepEffectPort = { readiness: () => ({ ready: true }), steps: ['push-ref', 'open-pull-request', 'read-back'],
    call: (step) => call(step) };
  const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, effect, clock);
  const intake = new AeepGrantIntakeCore(ledger, authenticator, clock);
  const grant = (over: Partial<Omit<AeepGrantMessage, 'signature'>> = {}): AeepGrantMessage => {
    const base = { taskId: 'gw-task', fence: 2, issuedAtMs: clock.nowMs(), ...over };
    return { ...base, signature: sign(base) };
  };
  return { dispatch, ledger, clock, call, gateway, intake, grant };
}

describe('grant intake and the fence generations (ADR 0139 Decision 3, Fence)', () => {
  it('should make the start refuse an older generation when a newer grant is recorded', async () => {
    const { dispatch, ledger, gateway, intake, grant, call } = setup();
    try {
      expect(await intake.observe(grant({ fence: 2 }))).toEqual({ status: 'recorded' });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
      expect(ledger.readAeepEffect(dispatch.key)).toBeUndefined();
      expect(call).not.toHaveBeenCalled();
      expect(ledger.readAeepFence('gw-task', 2)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should leave the current generation free to start when its own grant is recorded', async () => {
    const { dispatch, ledger, gateway, intake, grant } = setup();
    try {
      expect(await intake.observe(grant({ fence: 1 }))).toEqual({ status: 'recorded' });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'calls-finished', callsMade: 3 });
    } finally { ledger.close(); }
  });

  it('should stop the next call when a newer grant is recorded between calls', async () => {
    const { dispatch, ledger, gateway, intake, grant, call } = setup();
    try {
      call.mockImplementationOnce(async () => { await intake.observe(grant({ fence: 2 })); });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 1 });
      expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ fence: 1, endReason: 'revoked' });
    } finally { ledger.close(); }
  });

  it('should keep a recorded grant after a restart on a file-backed ledger', async () => {
    const file = dbFile();
    const first = setup(file);
    await first.intake.observe(first.grant({ fence: 3 }));
    first.ledger.close();
    const second = new SqliteJobLedger(file, { newId: () => 'job-2' });
    try {
      expect(second.readAeepFence('gw-task', 2)).toBe('stale');
      expect(second.readAeepFence('gw-task', 3)).toBe('ok');
    } finally { second.close(); }
  });

  it('should not touch another task when a grant names a different task', async () => {
    const { ledger, intake, grant } = setup();
    try {
      expect(await intake.observe(grant({ taskId: 'other-task', fence: 7 }))).toEqual({ status: 'recorded' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });
});

describe('stale grants and replay', () => {
  it('should refuse a stale grant and keep the higher generation', async () => {
    const { ledger, intake, grant } = setup();
    try {
      await intake.observe(grant({ fence: 3 }));
      expect(await intake.observe(grant({ fence: 2 }))).toEqual({ status: 'refused', reason: 'stale-grant' });
      expect(ledger.readAeepFence('gw-task', 3)).toBe('ok');
      expect(ledger.readAeepFence('gw-task', 2)).toBe('stale');
    } finally { ledger.close(); }
  });

  it('should refuse a grant at or below a revoked generation and never clear the revocation', async () => {
    const { ledger, intake, grant } = setup();
    try {
      ledger.revokeAeepFence('gw-task', 2, 'n-1', 1);
      expect(await intake.observe(grant({ fence: 2 }))).toEqual({ status: 'refused', reason: 'revoked' });
      expect(await intake.observe(grant({ fence: 1 }))).toEqual({ status: 'refused', reason: 'revoked' });
      expect(ledger.readAeepFence('gw-task', 2)).toBe('revoked');
      expect(await intake.observe(grant({ fence: 3 }))).toEqual({ status: 'recorded' });
    } finally { ledger.close(); }
  });

  it('should record a replayed grant again without moving the fence', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const message = grant({ fence: 2 });
      expect(await intake.observe(message)).toEqual({ status: 'recorded' });
      expect(await intake.observe(message)).toEqual({ status: 'recorded' });
      expect(ledger.readAeepFence('gw-task', 2)).toBe('ok');
      expect(ledger.readAeepFence('gw-task', 1)).toBe('stale');
    } finally { ledger.close(); }
  });

  it('should refuse an older grant replayed after a newer one', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const older = grant({ fence: 2 });
      await intake.observe(older);
      await intake.observe(grant({ fence: 4 }));
      expect(await intake.observe(older)).toEqual({ status: 'refused', reason: 'stale-grant' });
      expect(ledger.readAeepFence('gw-task', 4)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should refuse an older grant replayed after a revocation', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const message = grant({ fence: 2 });
      await intake.observe(message);
      ledger.revokeAeepFence('gw-task', 2, 'n-1', 1);
      expect(await intake.observe(message)).toEqual({ status: 'refused', reason: 'revoked' });
      expect(ledger.readAeepFence('gw-task', 2)).toBe('revoked');
    } finally { ledger.close(); }
  });
});

describe('grant intake authentication and failing closed', () => {
  it('should reject an unauthenticated or tampered grant and change nothing', async () => {
    const { ledger, intake, grant } = setup();
    try {
      const good = grant({ fence: 2 });
      expect(await intake.observe({ ...good, signature: 'forged' })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(await intake.observe({ ...good, fence: 9 })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a revocation signature presented as a grant', async () => {
    const { ledger, intake, clock } = setup();
    try {
      const fields = { taskId: 'gw-task', fence: 2, issuedAtMs: clock.nowMs() };
      const revocationSignature = sha(key + canonicalRevocationBytes({ ...fields, nonce: 'n-1' }));
      expect(await intake.observe({ ...fields, signature: revocationSignature })).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(canonicalGrantBytes(fields)).toBe('["aeep-grant-v1","gw-task",2,1000000]');
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a grant when the authentication check throws', async () => {
    const { ledger, clock, grant } = setup();
    try {
      const intake = new AeepGrantIntakeCore(ledger, { verify: async () => { throw new Error('verifier down'); } }, clock);
      expect(await intake.observe(grant())).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a correctly signed grant that is too old or dated far in the future', async () => {
    const { ledger, intake, grant, clock } = setup();
    try {
      expect(await intake.observe(grant({ issuedAtMs: clock.nowMs() - 10 * 60_000 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(await intake.observe(grant({ issuedAtMs: clock.nowMs() + 10 * 60_000 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(AEEP_GRANT_MAX_SKEW_MS).toBe(300_000);
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should record a grant exactly at the age limit and reject one a millisecond past it', async () => {
    const { ledger, intake, grant, clock } = setup();
    try {
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: clock.nowMs() - 300_001 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: clock.nowMs() - 300_000 }))).toEqual({ status: 'recorded' });
    } finally { ledger.close(); }
  });

  it('should reject, not record, a grant when the clock reading is not a number', async () => {
    const { ledger, grant } = setup();
    try {
      const brokenClock = new FakeClock();
      brokenClock.nowMs = () => Number.NaN;
      const intake = new AeepGrantIntakeCore(ledger, authenticator, brokenClock);
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: 0 }))).toEqual({ status: 'rejected', reason: 'stale-message' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should answer unavailable, not throw or record, when the clock throws', async () => {
    const { ledger, grant } = setup();
    try {
      const brokenClock = new FakeClock();
      brokenClock.nowMs = () => { throw new Error('clock broke'); };
      const intake = new AeepGrantIntakeCore(ledger, authenticator, brokenClock);
      expect(await intake.observe(grant({ fence: 2, issuedAtMs: 0 }))).toEqual({ status: 'unavailable' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a grant when the authentication check answers something other than true', async () => {
    const { ledger, clock, grant } = setup();
    try {
      const verify = async () => 'false' as unknown as boolean;
      const intake = new AeepGrantIntakeCore(ledger, { verify }, clock);
      expect(await intake.observe(grant())).toEqual({ status: 'rejected', reason: 'unauthenticated' });
      expect(ledger.readAeepFence('gw-task', 1)).toBe('ok');
    } finally { ledger.close(); }
  });

  it('should reject a malformed grant before the authentication check', async () => {
    const { ledger, clock, grant } = setup();
    try {
      const verify = vi.fn(async () => true);
      const intake = new AeepGrantIntakeCore(ledger, { verify }, clock);
      expect(await intake.observe(grant({ fence: 0 }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ fence: AEEP_MAX_FENCE + 1 }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ fence: 1.5 }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ taskId: ' gw-task ' }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ taskId: '' }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(grant({ issuedAtMs: Number.NaN }))).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(await intake.observe(null as unknown as AeepGrantMessage)).toEqual({ status: 'rejected', reason: 'invalid' });
      expect(verify).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should report unavailable, not recorded, when the ledger is down', async () => {
    const { clock, grant, ledger } = setup();
    ledger.close();
    const intake = new AeepGrantIntakeCore({ observeAeepGrant: () => { throw new Error('database is locked'); } }, authenticator, clock);
    expect(await intake.observe(grant())).toEqual({ status: 'unavailable' });
  });
});

/** Signs exactly as AEEP's `ed25519Signer` does (IcodeNet/icode-aeep `src/host/factory-sender-wiring.ts`): Ed25519 over the
 * UTF-8 canonical bytes, sent as unpadded base64url. */
const aeepSign = (privateKey: KeyObject, canonical: string) => signBytes(null, Buffer.from(canonical, 'utf8'), privateKey).toString('base64url');

describe('the Ed25519 grant signature check, matching AEEP\'s sender', () => {
  const aeep = generateKeyPairSync('ed25519');
  const check = new Ed25519GrantAuthenticator(aeep.publicKey);
  const fields = { taskId: 'gw-task', fence: 2, issuedAtMs: 1_000_000 };
  const signed = (over: Partial<AeepGrantMessage> = {}): AeepGrantMessage =>
    ({ ...fields, signature: aeepSign(aeep.privateKey, canonicalGrantBytes(fields)), ...over });

  it('should accept a grant signed the way AEEP signs it', async () => {
    expect(await check.verify(signed())).toBe(true);
  });

  it('should reject a grant whose task, generation or issue time was changed after signing', async () => {
    expect(await check.verify(signed({ taskId: 'other-task' }))).toBe(false);
    expect(await check.verify(signed({ fence: 3 }))).toBe(false);
    expect(await check.verify(signed({ issuedAtMs: 1_000_001 }))).toBe(false);
  });

  it('should reject a grant signed by another key', async () => {
    const other = generateKeyPairSync('ed25519');
    expect(await check.verify(signed({ signature: aeepSign(other.privateKey, canonicalGrantBytes(fields)) }))).toBe(false);
  });

  it('should reject a revocation signature from the same key presented as a grant', async () => {
    const revocation = canonicalRevocationBytes({ taskId: fields.taskId, fence: fields.fence, nonce: 'n-1', issuedAtMs: fields.issuedAtMs });
    expect(await check.verify(signed({ signature: aeepSign(aeep.privateKey, revocation) }))).toBe(false);
  });

  it('should reject a padded, standard base64, hex or truncated copy of a valid signature', async () => {
    const good = signed().signature;
    const raw = Buffer.from(good, 'base64url');
    for (const signature of [good + '==', raw.toString('base64'), raw.toString('hex'), good.slice(0, 85), good + 'A', '', ' ' + good.slice(1)]) {
      if (signature === good) continue;
      expect(await check.verify(signed({ signature }))).toBe(false);
    }
  });

  it('should reject a signature whose last character carries bits a 64-byte value cannot have', async () => {
    const good = signed().signature;
    // The last of 86 characters holds 2 data bits; changing only its unused bits keeps the bytes but not the text.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(good.charAt(85));
    const altered = good.slice(0, 85) + alphabet[last ^ 1];
    expect(Buffer.from(altered, 'base64url').equals(Buffer.from(good, 'base64url'))).toBe(true);
    expect(await check.verify(signed({ signature: altered }))).toBe(false);
  });

  it('should reject, not throw, when the signature is not a string', async () => {
    expect(await check.verify(signed({ signature: 42 as unknown as string }))).toBe(false);
  });

  it('should refuse to be built with a private key or a key that is not Ed25519', () => {
    expect(() => new Ed25519GrantAuthenticator(aeep.privateKey)).toThrow('Ed25519 public key');
    expect(() => new Ed25519GrantAuthenticator(generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey)).toThrow('Ed25519 public key');
    expect(() => new Ed25519GrantAuthenticator(undefined as unknown as KeyObject)).toThrow('Ed25519 public key');
  });

  it('should refuse to be built when the key only looks like an Ed25519 public key', () => {
    const lookAlike = { type: 'public', asymmetricKeyType: 'ed25519' } as unknown as KeyObject;
    expect(() => new Ed25519GrantAuthenticator(lookAlike)).toThrow('The grant check needs an Ed25519 public key');
    expect(() => new Ed25519GrantAuthenticator(Object.create(KeyObject.prototype) as KeyObject)).toThrow('The grant check needs an Ed25519 public key');
    // An object made from the KeyObject prototype with its own copied fields.
    const branded = Object.create(KeyObject.prototype, { type: { value: 'public' }, asymmetricKeyType: { value: 'ed25519' } }) as KeyObject;
    expect(branded instanceof KeyObject && branded.type === 'public' && branded.asymmetricKeyType === 'ed25519').toBe(true);
    expect(() => new Ed25519GrantAuthenticator(branded)).toThrow('The grant check needs an Ed25519 public key');
    // A proxy (an object standing in for another) that claims the KeyObject prototype.
    const proxied = new Proxy({ type: 'public', asymmetricKeyType: 'ed25519' }, { getPrototypeOf: () => KeyObject.prototype }) as unknown as KeyObject;
    expect(proxied instanceof KeyObject).toBe(true);
    expect(() => new Ed25519GrantAuthenticator(proxied)).toThrow('The grant check needs an Ed25519 public key');
    // A proxy around a real public key.
    expect(() => new Ed25519GrantAuthenticator(new Proxy(aeep.publicKey, {}))).toThrow('The grant check needs an Ed25519 public key');
    // A real Ed25519 private key whose own `type` field is set to 'public'.
    const shadowed = generateKeyPairSync('ed25519').privateKey;
    Object.defineProperty(shadowed, 'type', { value: 'public' });
    expect(shadowed.type).toBe('public');
    expect(() => new Ed25519GrantAuthenticator(shadowed)).toThrow('The grant check needs an Ed25519 public key');
    // Real keys with their own `export` that claims to be an Ed25519 public key: a private key and an X25519 key.
    const ed25519Jwk = () => ({ kty: 'OKP', crv: 'Ed25519', x: 'x' });
    const privateWithExport = generateKeyPairSync('ed25519').privateKey;
    Object.defineProperty(privateWithExport, 'export', { value: ed25519Jwk });
    expect(() => new Ed25519GrantAuthenticator(privateWithExport)).toThrow('The grant check needs an Ed25519 public key');
    const x25519WithExport = generateKeyPairSync('x25519').publicKey;
    Object.defineProperty(x25519WithExport, 'export', { value: ed25519Jwk });
    expect(() => new Ed25519GrantAuthenticator(x25519WithExport)).toThrow('The grant check needs an Ed25519 public key');
    // A private key moved onto a prototype (like a subclass) that overrides `type` and `export`.
    const overriding = Object.create(Object.getPrototypeOf(generateKeyPairSync('ed25519').privateKey), {
      type: { get: () => 'public' },
      export: { value: ed25519Jwk },
    });
    const subclassed = generateKeyPairSync('ed25519').privateKey;
    Object.setPrototypeOf(subclassed, overriding);
    expect(subclassed.type).toBe('public');
    expect(() => new Ed25519GrantAuthenticator(subclassed)).toThrow('The grant check needs an Ed25519 public key');
    // Not a key object at all, but with its own `export` that answers like an Ed25519 public key.
    const fakeWithExport = Object.create(KeyObject.prototype, { type: { value: 'public' }, asymmetricKeyType: { value: 'ed25519' }, export: { value: ed25519Jwk } }) as KeyObject;
    expect(() => new Ed25519GrantAuthenticator(fakeWithExport)).toThrow('The grant check needs an Ed25519 public key');
  });

  it('should refuse real public keys of the wrong kind, including the other OKP curves and a key Node cannot export as a JWK', () => {
    for (const key of [generateKeyPairSync('x25519').publicKey, generateKeyPairSync('ed448').publicKey, generateKeyPairSync('x448').publicKey]) {
      expect(() => new Ed25519GrantAuthenticator(key)).toThrow('The grant check needs an Ed25519 public key');
    }
    // Node cannot export a DSA key as a JWK, so the export throws; the check must still answer with its own message.
    const dsa = generateKeyPairSync('dsa', { modulusLength: 1024, divisorLength: 160 }).publicKey;
    expect(() => new Ed25519GrantAuthenticator(dsa)).toThrow('The grant check needs an Ed25519 public key');
  });

  it('should still accept a good grant when the real public key passed in is altered after it passes the check', async () => {
    // Node 22's crypto.verify reads `type` from the object itself, so the check must verify with its own copy.
    const noPrototype = generateKeyPairSync('ed25519');
    Object.setPrototypeOf(noPrototype.publicKey, null);
    const plainPrototype = generateKeyPairSync('ed25519');
    Object.setPrototypeOf(plainPrototype.publicKey, Object.prototype);
    const secretType = generateKeyPairSync('ed25519');
    Object.defineProperty(secretType.publicKey, 'type', { value: 'secret' });
    for (const pair of [noPrototype, plainPrototype, secretType]) {
      const altered = new Ed25519GrantAuthenticator(pair.publicKey);
      const grant = { ...fields, signature: aeepSign(pair.privateKey, canonicalGrantBytes(fields)) };
      expect(await altered.verify(grant)).toBe(true);
      expect(await altered.verify({ ...grant, fence: 3 })).toBe(false);
    }
  });

  it('should keep its key copy where other code cannot reach it, so replacing or altering `publicKey` on it changes nothing', async () => {
    const pair = generateKeyPairSync('ed25519');
    const auth = new Ed25519GrantAuthenticator(pair.publicKey);
    const grant = { ...fields, signature: aeepSign(pair.privateKey, canonicalGrantBytes(fields)) };
    // A TypeScript `private` field is an ordinary property at run time; a JavaScript `#` field is not.
    expect('publicKey' in auth).toBe(false);
    expect(Object.getOwnPropertyNames(auth)).toEqual([]);
    expect((auth as unknown as { publicKey?: unknown }).publicKey).toBeUndefined();
    // Setting `publicKey` to another key, or to a copy whose own `type` reads 'secret' (which Node 22's crypto.verify
    // reads from the object itself), adds a new property that the check never uses.
    (auth as unknown as { publicKey: KeyObject }).publicKey = generateKeyPairSync('ed25519').publicKey;
    expect(await auth.verify(grant)).toBe(true);
    const secretType = generateKeyPairSync('ed25519').publicKey;
    Object.defineProperty(secretType, 'type', { value: 'secret' });
    (auth as unknown as { publicKey: KeyObject }).publicKey = secretType;
    expect(await auth.verify(grant)).toBe(true);
    expect(await auth.verify({ ...grant, fence: 3 })).toBe(false);
  });

  it('should be built when the key is a real Ed25519 public KeyObject', () => {
    expect(aeep.publicKey).toBeInstanceOf(KeyObject);
    expect(new Ed25519GrantAuthenticator(aeep.publicKey)).toBeInstanceOf(Ed25519GrantAuthenticator);
  });

  it('should fail closed, answering false and not throwing, when building the signed text throws inside the check', async () => {
    // A BigInt generation cannot be written as JSON, so the check throws inside its own try; the catch must answer false.
    const bigFence = signed({ fence: 1n as unknown as number });
    expect(() => canonicalGrantBytes(bigFence)).toThrow(TypeError);
    await expect(check.verify(bigFence)).resolves.toBe(false);
  });

  it('should make the fence refuse the older generation once an AEEP-signed grant is recorded through the core', async () => {
    const { dispatch, ledger, gateway, clock, call } = setup();
    try {
      const intake = new AeepGrantIntakeCore(ledger, check, clock);
      const base = { taskId: 'gw-task', fence: 2, issuedAtMs: clock.nowMs() };
      expect(await intake.observe({ ...base, signature: aeepSign(aeep.privateKey, canonicalGrantBytes(base)) })).toEqual({ status: 'recorded' });
      expect(await gateway.attempt(dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
      expect(call).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });
});
