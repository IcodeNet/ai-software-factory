import express from 'express';
import request from 'supertest';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AeepGrantIntakeCore, canonicalGrantBytes, type AeepGrantMessage } from './aeep-grant-intake';
import { AEEP_INBOUND_BASE_PATH, AEEP_INBOUND_BODY_LIMIT_BYTES, createAeepInboundRouter, machineSenderCheck } from './aeep-inbound-http';
import { AeepPrGateway, AeepRevocationCore, canonicalRevocationBytes, type AeepEffectPort, type AeepRevocationMessage } from './aeep-pr-gateway';
import { PinnedControllerVerifier } from './aeep-trusted-authority';
import { FakeClock, makeDispatch, sha } from './__mocks__/makeMockAeepGateway.mock';
import { SqliteJobLedger } from '../ledger/job-ledger';

const commit = 'b'.repeat(40);
const key = 'fake-inbound-key';
const signRevocation = (m: Omit<AeepRevocationMessage, 'signature'>) => sha(key + canonicalRevocationBytes(m));
const signGrant = (m: Omit<AeepGrantMessage, 'signature'>) => sha(key + canonicalGrantBytes(m));
const bearer = 'Bearer fixture-sender';
const revocations = `${AEEP_INBOUND_BASE_PATH}/revocations`;
const grants = `${AEEP_INBOUND_BASE_PATH}/grants`;

class BrokenClock extends FakeClock {
  override nowMs(): number { throw new Error('clock broke'); }
}

/**
 * Sends the headers, waits for the deadline's answer, runs `between`, and only then sends the body, so the route has to
 * decide what to do with a body that arrives after it has answered. Resolves with the status the route sent.
 */
async function sendBodyLate(app: express.Express, path: string, body: string, between: () => void): Promise<number> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { authorization: bearer, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
    req.flushHeaders();
    const [res] = await once(req, 'response') as [IncomingMessage];
    res.resume();
    between();
    req.end(body);
    await once(res, 'end');
    // Give a route that wrongly carries on time to reach the core.
    await new Promise<void>(r => setTimeout(r, 50));
    return res.statusCode ?? 0;
  } finally { server.close(); }
}

const ledgers: SqliteJobLedger[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const ledger of ledgers.splice(0)) ledger.close(); });

/** Generation 1 of `in-task` reserved, both cores and a gateway on one ledger and clock, and the route in an app. */
function fixture(opts: { clock?: FakeClock; timeoutMs?: number } = {}) {
  const dispatch = makeDispatch('in-task', 1);
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledgers.push(ledger);
  ledger.reserveAeepDispatch({ taskId: 'in-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const clock = opts.clock ?? new FakeClock();
  const revocationCore = new AeepRevocationCore(ledger, { verify: async (m) => m.signature === signRevocation(m) }, clock);
  const grantCore = new AeepGrantIntakeCore(ledger, { verify: async (m) => m.signature === signGrant(m) }, clock);
  const revoke = vi.spyOn(revocationCore, 'revoke');
  const observe = vi.spyOn(grantCore, 'observe');
  const authenticate = vi.fn(async (credential: string, _signal: AbortSignal) => credential === 'fixture-sender');
  const call = vi.fn(async () => {});
  const effect: AeepEffectPort = { readiness: () => ({ ready: true }), steps: ['push-ref', 'open-pull-request'], call };
  const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, effect, new FakeClock());
  const app = express();
  app.use(createAeepInboundRouter({ revocations: revocationCore, grants: grantCore, authenticate, timeoutMs: opts.timeoutMs }));
  const revocation = (over: Partial<Omit<AeepRevocationMessage, 'signature'>> = {}) => {
    const base = { taskId: 'in-task', fence: 1, nonce: 'nonce-1', issuedAtMs: 1_000_000, ...over };
    return { ...base, signature: signRevocation(base) };
  };
  const grant = (over: Partial<Omit<AeepGrantMessage, 'signature'>> = {}) => {
    const base = { taskId: 'in-task', fence: 2, issuedAtMs: 1_000_000, ...over };
    return { ...base, signature: signGrant(base) };
  };
  return { app, dispatch, ledger, revoke, observe, authenticate, call, gateway, revocation, grant };
}

describe('AEEP inbound route: authentication', () => {
  it('should answer 401 without reading the body when no bearer credential is sent', async () => {
    const f = fixture();
    await request(f.app).post(revocations).send(f.revocation()).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    await request(f.app).post(grants).set('Authorization', 'Basic abc').send(f.grant()).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.observe).not.toHaveBeenCalled();
  });

  it('should answer 401 and change nothing when the sender check refuses the credential', async () => {
    const f = fixture();
    await request(f.app).post(revocations).set('Authorization', 'Bearer someone-else').send(f.revocation()).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 401 when the sender check throws', async () => {
    const f = fixture();
    f.authenticate.mockRejectedValueOnce(new Error('identity service down'));
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(f.observe).not.toHaveBeenCalled();
  });

  it('should answer 503 and never reach the core when the sender check does not settle in time', async () => {
    const f = fixture({ timeoutMs: 10 });
    let settle!: (value: boolean) => void;
    f.authenticate.mockImplementationOnce(() => new Promise<boolean>(r => { settle = r; }));
    await request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation()).expect(503, { status: 'unavailable' });
    settle(true);
    await new Promise<void>(r => setImmediate(r));
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should never reach the core when the sender check settles after the deadline and the body arrives later', async () => {
    const f = fixture({ timeoutMs: 20 });
    let settle!: (value: boolean) => void;
    f.authenticate.mockImplementationOnce(() => new Promise<boolean>(r => { settle = r; }));
    const late = await sendBodyLate(f.app, revocations, JSON.stringify(f.revocation()), () => settle(true));
    expect(late).toBe(503);
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should never reach the core when the body arrives after the deadline', async () => {
    const f = fixture({ timeoutMs: 20 });
    const late = await sendBodyLate(f.app, revocations, JSON.stringify(f.revocation()), () => undefined);
    expect(late).toBe(503);
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should refuse a timeout outside 1 to 30,000 milliseconds when the router is built', () => {
    const f = fixture();
    expect(() => createAeepInboundRouter({ revocations: { revoke: f.revoke }, grants: { observe: f.observe }, authenticate: f.authenticate, timeoutMs: 0 })).toThrow('Invalid inbound timeout');
  });
});

describe('AEEP inbound route: the sender check runs before the body is read', () => {
  it.each([
    ['no credential', undefined],
    ['a wrong credential', 'Bearer someone-else'],
  ])('should answer 401, not 413, for %s with a 9,000-byte body', async (_name, header) => {
    const f = fixture();
    const sent = request(f.app).post(revocations).set('Content-Type', 'application/json');
    await (header === undefined ? sent : sent.set('Authorization', header)).send(JSON.stringify({ ...f.revocation(), signature: 'x'.repeat(9000) }))
      .expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(f.revoke).not.toHaveBeenCalled();
  });

  it.each([
    ['no credential', undefined],
    ['a wrong credential', 'Bearer someone-else'],
  ])('should answer 401, not 400, for %s with broken JSON', async (_name, header) => {
    const f = fixture();
    const sent = request(f.app).post(grants).set('Content-Type', 'application/json');
    await (header === undefined ? sent : sent.set('Authorization', header)).send('{"taskId":')
      .expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(f.observe).not.toHaveBeenCalled();
  });

  it('should answer 401, not 400, for a wrong credential with an extra field', async () => {
    const f = fixture();
    await request(f.app).post(revocations).set('Authorization', 'Bearer someone-else').send({ ...f.revocation(), proof: 'controller' })
      .expect(401, { status: 'rejected', reason: 'unauthenticated' });
  });
});

describe('AEEP inbound route: revocations', () => {
  it('should acknowledge a revocation, and then no new effect starts for that generation', async () => {
    const f = fixture();
    await request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation())
      .expect('Cache-Control', 'no-store')
      .expect(200, { status: 'acknowledged', effect: 'no-effect-started', replayed: false });
    expect(await f.gateway.attempt(f.dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
    expect(f.call).not.toHaveBeenCalled();
    expect(f.ledger.readAeepEffect(f.dispatch.key)).toBeUndefined();
  });

  it('should acknowledge a replay as replayed', async () => {
    const f = fixture();
    await request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation()).expect(200);
    await request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation())
      .expect(200, { status: 'acknowledged', effect: 'no-effect-started', replayed: true });
  });

  it('should answer 401 for a bad signature and 422 for a message dated too far from the clock', async () => {
    const f = fixture();
    await request(f.app).post(revocations).set('Authorization', bearer).send({ ...f.revocation(), signature: 'forged' })
      .expect(401, { status: 'rejected', reason: 'unauthenticated' });
    await request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation({ issuedAtMs: 0 }))
      .expect(422, { status: 'rejected', reason: 'stale-message' });
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 503, not an acknowledgement, when the clock throws', async () => {
    const f = fixture({ clock: new BrokenClock() });
    await request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation()).expect(503, { status: 'unavailable' });
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });
});

describe('AEEP inbound route: grants', () => {
  it('should record a grant, and then the older generation cannot start', async () => {
    const f = fixture();
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(200, { status: 'recorded' });
    expect(await f.gateway.attempt(f.dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
  });

  it('should answer 409 for a grant older than one already recorded', async () => {
    const f = fixture();
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant({ fence: 3 })).expect(200);
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant({ fence: 2 })).expect(409, { status: 'refused', reason: 'stale-grant' });
  });

  it('should answer 503 unavailable when the clock throws', async () => {
    const f = fixture({ clock: new BrokenClock() });
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(503, { status: 'unavailable' });
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });
});

describe('AEEP inbound route: the request body', () => {
  it('should answer 413 and never reach the core when an authenticated body is over the limit', async () => {
    const f = fixture();
    expect(AEEP_INBOUND_BODY_LIMIT_BYTES).toBe(8192);
    await request(f.app).post(revocations).set('Authorization', bearer).send({ ...f.revocation(), signature: 'x'.repeat(9000) })
      .expect(413, { status: 'rejected', reason: 'invalid' });
    await request(f.app).post(grants).set('Authorization', bearer).send({ ...f.grant(), signature: 'x'.repeat(9000) })
      .expect(413, { status: 'rejected', reason: 'invalid' });
    expect(f.authenticate).toHaveBeenCalledTimes(2);
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.observe).not.toHaveBeenCalled();
  });

  it.each([
    ['an extra field', { proof: 'controller' }],
    ['a fence given as text', { fence: '1' }],
    ['no signature', { signature: undefined }],
  ])('should answer 400 and never reach the core for a revocation with %s', async (_name, over) => {
    const f = fixture();
    await request(f.app).post(revocations).set('Authorization', bearer).send({ ...f.revocation(), ...over }).expect(400, { status: 'rejected', reason: 'invalid' });
    expect(f.revoke).not.toHaveBeenCalled();
  });

  it('should answer 400 for a body that is not JSON', async () => {
    const f = fixture();
    await request(f.app).post(grants).set('Authorization', bearer).set('Content-Type', 'application/json').send('{"taskId":').expect(400, { status: 'rejected', reason: 'invalid' });
    expect(f.observe).not.toHaveBeenCalled();
  });

  it('should answer 503, never an exception, when a core throws', async () => {
    const f = fixture();
    f.observe.mockRejectedValueOnce(new Error('broken'));
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(503, { status: 'unavailable' });
  });
});

describe('the offline machine sender check', () => {
  const credential = 'A'.repeat(43);
  const credentialDigest = createHash('sha256').update(credential, 'utf8').digest('hex');
  const now = () => 1_000;
  const verifier = () => new PinnedControllerVerifier({ subject: 'aeep-controller', workerId: 'aeep', expiresAt: 60_000, credentialDigest }, now);

  it('should accept the pinned credential for the configured sender', async () => {
    expect(await machineSenderCheck(verifier(), 'aeep-controller', now)(credential, new AbortController().signal)).toBe(true);
  });

  it('should refuse the pinned credential when the identity is another sender', async () => {
    expect(await machineSenderCheck(verifier(), 'someone-else', now)(credential, new AbortController().signal)).toBe(false);
  });

  it('should refuse a credential whose digest does not match', async () => {
    expect(await machineSenderCheck(verifier(), 'aeep-controller', now)('B'.repeat(43), new AbortController().signal)).toBe(false);
  });

  it('should refuse an identity that has expired by the clock', async () => {
    const fake = { verify: async () => ({ subject: 'aeep-controller', workerId: 'aeep', expiresAt: 1_000 }) };
    expect(await machineSenderCheck(fake, 'aeep-controller', now)(credential, new AbortController().signal)).toBe(false);
  });

  it('should refuse, not throw, when the verifier or the clock throws', async () => {
    const throwing = { verify: async () => { throw new Error('down'); } };
    const fine = { verify: async () => ({ subject: 'aeep-controller', workerId: 'aeep', expiresAt: 60_000 }) };
    expect(await machineSenderCheck(throwing, 'aeep-controller', now)(credential, new AbortController().signal)).toBe(false);
    expect(await machineSenderCheck(fine, 'aeep-controller', () => { throw new Error('clock broke'); })(credential, new AbortController().signal)).toBe(false);
  });
});
