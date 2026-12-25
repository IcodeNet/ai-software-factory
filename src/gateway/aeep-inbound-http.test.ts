import express from 'express';
import request from 'supertest';
import { createHash, generateKeyPairSync, sign as signBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AEEP_GRANT_MAX_SKEW_MS, AeepGrantIntakeCore, Ed25519GrantAuthenticator, canonicalGrantBytes, type AeepGrantMessage } from './aeep-grant-intake';
import { AEEP_INBOUND_BASE_PATH, AEEP_INBOUND_BODY_LIMIT_BYTES, AEEP_INBOUND_MAX_IN_FLIGHT, AEEP_INBOUND_RECEIVE_TIMEOUT_MS, AEEP_INBOUND_SERVER_HEADERS_TIMEOUT_MS,
  AEEP_INBOUND_SERVER_REQUEST_TIMEOUT_MS, createAeepInboundRouter, limitAeepInboundServerTimes, machineSenderCheck } from './aeep-inbound-http';
import { AEEP_REVOCATION_MAX_SKEW_MS, AeepPrGateway, AeepRevocationCore, canonicalRevocationBytes, type AeepEffectPort, type AeepRevocationMessage } from './aeep-pr-gateway';
import { Ed25519RevocationAuthenticator } from './aeep-revocation-check';
import { aeepSignerPublicKeyFromPem } from './aeep-signer-key';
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
async function sendBodyLate(app: express.Express, path: string, body: string, between: () => void, headers?: (h: IncomingMessage['headers']) => void): Promise<number> {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  try {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST',
      headers: { authorization: bearer, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
    req.flushHeaders();
    const [res] = await once(req, 'response') as [IncomingMessage];
    res.resume();
    headers?.(res.headers);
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
function fixture(opts: { clock?: FakeClock; timeoutMs?: number; receiveTimeoutMs?: number; maxInFlight?: number } = {}) {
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
  app.use(createAeepInboundRouter({ revocations: revocationCore, grants: grantCore, authenticate, timeoutMs: opts.timeoutMs,
    receiveTimeoutMs: opts.receiveTimeoutMs, maxInFlight: opts.maxInFlight }));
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

/** A promise with its resolve function, for a check the test settles by hand. */
function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
const tick = () => new Promise<void>(r => setImmediate(r));

describe('AEEP inbound route: the limit on requests running at once', () => {
  it('should default to 8 requests at once', () => {
    expect(AEEP_INBOUND_MAX_IN_FLIGHT).toBe(8);
  });

  it('should answer 503 with Retry-After, without running the sender check, a request over the limit', async () => {
    const f = fixture({ maxInFlight: 2 });
    const held = [pending<boolean>(), pending<boolean>()];
    f.authenticate.mockImplementationOnce(() => held[0]!.promise).mockImplementationOnce(() => held[1]!.promise);
    const first = request(f.app).post(revocations).set('Authorization', bearer).send(f.revocation()).then(r => r.status);
    const second = request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).then(r => r.status);
    await vi.waitFor(() => expect(f.authenticate).toHaveBeenCalledTimes(2));
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant({ fence: 3 }))
      .expect('Retry-After', '1').expect('Cache-Control', 'no-store').expect(503, { status: 'unavailable' });
    expect(f.authenticate).toHaveBeenCalledTimes(2);
    expect(f.observe).not.toHaveBeenCalled();
    held[0]!.resolve(true);
    held[1]!.resolve(true);
    expect(await first).toBe(200);
    expect(await second).toBe(200);
    // Both slots are free again.
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant({ fence: 3 })).expect(200, { status: 'recorded' });
  });

  it('should free the slot after a request the sender check refuses, or whose check throws', async () => {
    const f = fixture({ maxInFlight: 1 });
    f.authenticate.mockRejectedValueOnce(new Error('down'));
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(401);
    await request(f.app).post(grants).set('Authorization', 'Bearer someone-else').send(f.grant()).expect(401);
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(200, { status: 'recorded' });
  });

  it('should free the slot after a body the parser refuses, and after a core that throws', async () => {
    const f = fixture({ maxInFlight: 1 });
    await request(f.app).post(grants).set('Authorization', bearer).set('Content-Type', 'application/json').send('{"taskId":').expect(400);
    f.observe.mockRejectedValueOnce(new Error('broken'));
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(503);
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(200, { status: 'recorded' });
  });

  it('should free the slot once a check that honours the abort signal stops at the deadline', async () => {
    const f = fixture({ maxInFlight: 1, timeoutMs: 10 });
    f.authenticate.mockImplementationOnce((_c, signal) => new Promise<boolean>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(503, { status: 'unavailable' });
    await tick();
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(200, { status: 'recorded' });
  });

  it('should free the slot when the caller hangs up mid-request', async () => {
    const f = fixture({ maxInFlight: 1 });
    let seen: AbortSignal | undefined;
    f.authenticate.mockImplementationOnce((_c, signal) => { seen = signal; return new Promise<boolean>((_r, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))); });
    const server = f.app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      const body = JSON.stringify(f.grant());
      const req = httpRequest({ host: '127.0.0.1', port, path: grants, method: 'POST', headers: { authorization: bearer, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } });
      req.on('error', () => undefined);
      req.flushHeaders();
      await vi.waitFor(() => expect(seen).toBeDefined());
      req.destroy();
      await vi.waitFor(() => expect(seen?.aborted).toBe(true));
      await tick();
      await request(server).post(grants).set('Authorization', bearer).send(f.grant()).expect(200, { status: 'recorded' });
    } finally { server.close(); }
  });

  it('should keep the slot of a check that ignores the abort signal until it ends, refusing others meanwhile', async () => {
    const f = fixture({ maxInFlight: 1, timeoutMs: 10 });
    const held = pending<boolean>();
    f.authenticate.mockImplementationOnce(() => held.promise);
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(503, { status: 'unavailable' });
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect('Retry-After', '1').expect(503);
    expect(f.authenticate).toHaveBeenCalledTimes(1);
    held.resolve(true);
    await tick();
    expect(f.observe).not.toHaveBeenCalled();
    await request(f.app).post(grants).set('Authorization', bearer).send(f.grant()).expect(200, { status: 'recorded' });
  });

  it.each([0, 65, 1.5])('should refuse a limit of %s when the router is built', (maxInFlight) => {
    const f = fixture();
    expect(() => createAeepInboundRouter({ revocations: { revoke: f.revoke }, grants: { observe: f.observe }, authenticate: f.authenticate, maxInFlight }))
      .toThrow('Invalid inbound limit on requests at once');
  });
});

describe('AEEP inbound route: the abort signal reaches the signature checks', () => {
  function withChecks(timeoutMs: number) {
    const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
    ledgers.push(ledger);
    const clock = new FakeClock();
    const grantCheck = pending<boolean>();
    const revocationCheck = pending<boolean>();
    const grantVerify = vi.fn((_m: AeepGrantMessage, _signal?: AbortSignal) => grantCheck.promise);
    const revocationVerify = vi.fn((_m: AeepRevocationMessage, _signal?: AbortSignal) => revocationCheck.promise);
    const app = express();
    app.use(createAeepInboundRouter({ timeoutMs, authenticate: async () => true,
      grants: new AeepGrantIntakeCore(ledger, { verify: grantVerify }, clock),
      revocations: new AeepRevocationCore(ledger, { verify: revocationVerify }, clock) }));
    return { ledger, clock, grantCheck, revocationCheck, grantVerify, revocationVerify, app };
  }

  it('should pass the request signal to the grant check, abort it at the deadline and record nothing after', async () => {
    const w = withChecks(20);
    const base = { taskId: 'in-task', fence: 2, issuedAtMs: w.clock.nowMs() };
    await request(w.app).post(grants).set('Authorization', bearer).send({ ...base, signature: 'sig' }).expect(503, { status: 'unavailable' });
    const signal = w.grantVerify.mock.calls[0]?.[1];
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(true);
    w.grantCheck.resolve(true);
    await tick();
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should pass the request signal to the revocation check, abort it at the deadline and write nothing after', async () => {
    const w = withChecks(20);
    const base = { taskId: 'in-task', fence: 1, nonce: 'n-1', issuedAtMs: w.clock.nowMs() };
    await request(w.app).post(revocations).set('Authorization', bearer).send({ ...base, signature: 'sig' }).expect(503, { status: 'unavailable' });
    const signal = w.revocationVerify.mock.calls[0]?.[1];
    expect(signal?.aborted).toBe(true);
    w.revocationCheck.resolve(true);
    await tick();
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should not start either check for a request already aborted', async () => {
    const w = withChecks(1000);
    const aborted = AbortSignal.abort();
    const grantCore = new AeepGrantIntakeCore(w.ledger, { verify: w.grantVerify }, w.clock);
    const revocationCore = new AeepRevocationCore(w.ledger, { verify: w.revocationVerify }, w.clock);
    expect(await grantCore.observe({ taskId: 'in-task', fence: 2, issuedAtMs: w.clock.nowMs(), signature: 's' }, aborted)).toEqual({ status: 'unavailable' });
    expect(await revocationCore.revoke({ taskId: 'in-task', fence: 1, nonce: 'n', issuedAtMs: w.clock.nowMs(), signature: 's' }, aborted)).toEqual({ status: 'unavailable' });
    expect(w.grantVerify).not.toHaveBeenCalled();
    expect(w.revocationVerify).not.toHaveBeenCalled();
  });

  it('should have the Ed25519 grant check refuse, without checking, when the signal has already aborted', async () => {
    const pair = generateKeyPairSync('ed25519');
    const base = { taskId: 'in-task', fence: 2, issuedAtMs: 1_000 };
    const message = { ...base, signature: signBytes(null, Buffer.from(canonicalGrantBytes(base), 'utf8'), pair.privateKey).toString('base64url') };
    const check = new Ed25519GrantAuthenticator(pair.publicKey);
    expect(await check.verify(message, new AbortController().signal)).toBe(true);
    expect(await check.verify(message)).toBe(true);
    expect(await check.verify(message, AbortSignal.abort())).toBe(false);
  });
});

describe('AEEP inbound route: the body receive limit', () => {
  it('should default to 2 seconds', () => {
    expect(AEEP_INBOUND_RECEIVE_TIMEOUT_MS).toBe(2000);
  });

  it('should answer 503, close the connection and never reach the core when the body is slower than the receive limit', async () => {
    const f = fixture({ timeoutMs: 5000, receiveTimeoutMs: 20 });
    const started = Date.now();
    let connection: string | undefined;
    const late = await sendBodyLate(f.app, grants, JSON.stringify(f.grant()), () => undefined, (h) => { connection = h.connection; });
    expect(late).toBe(503);
    expect(connection).toBe('close');
    // Answered by the receive limit, not the 5-second deadline.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should still close the connection when the receive limit equals the deadline and the deadline answers first', async () => {
    // Both are 40 ms; the deadline's timer starts first, so it answers while the body is still owed.
    const f = fixture({ timeoutMs: 40, receiveTimeoutMs: 40 });
    let connection: string | undefined;
    const late = await sendBodyLate(f.app, grants, JSON.stringify(f.grant()), () => undefined, (h) => { connection = h.connection; });
    expect(late).toBe(503);
    expect(connection).toBe('close');
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should keep the connection open after a normal answer, so it can be reused', async () => {
    // Only a stalled body closes the connection. The caller asks to keep it open, as a reusing client would.
    const f = fixture();
    const res = await request(f.app).post(grants).set('Authorization', bearer).set('Connection', 'keep-alive').send(f.grant()).expect(200, { status: 'recorded' });
    expect(res.headers.connection).toBe('keep-alive');
  });

  it('should refuse a receive limit longer than the deadline, or under 1 millisecond, when the router is built', () => {
    const f = fixture();
    const build = (receiveTimeoutMs: number) => () => createAeepInboundRouter({ revocations: { revoke: f.revoke }, grants: { observe: f.observe }, authenticate: f.authenticate, timeoutMs: 100, receiveTimeoutMs });
    expect(build(101)).toThrow('Invalid inbound receive timeout');
    expect(build(0)).toThrow('Invalid inbound receive timeout');
    expect(build(100)).not.toThrow();
  });
});

describe('AEEP inbound route: the embedding server\'s receive and request timeouts', () => {
  it('should set 10 and 30 seconds by default, and never raise a lower limit', () => {
    expect([AEEP_INBOUND_SERVER_HEADERS_TIMEOUT_MS, AEEP_INBOUND_SERVER_REQUEST_TIMEOUT_MS]).toEqual([10_000, 30_000]);
    const unset = { headersTimeout: 60_000, requestTimeout: 0 };
    limitAeepInboundServerTimes(unset);
    expect(unset).toEqual({ headersTimeout: 10_000, requestTimeout: 30_000 });
    const lower = { headersTimeout: 3_000, requestTimeout: 4_000 };
    limitAeepInboundServerTimes(lower);
    expect(lower).toEqual({ headersTimeout: 3_000, requestTimeout: 4_000 });
    const odd = { headersTimeout: 20_000, requestTimeout: 5_000 };
    limitAeepInboundServerTimes(odd);
    expect(odd).toEqual({ headersTimeout: 5_000, requestTimeout: 5_000 });
  });

  it('should refuse limits where the headers may take longer than the whole request', () => {
    expect(() => limitAeepInboundServerTimes({ headersTimeout: 0, requestTimeout: 0 }, { headersTimeoutMs: 20, requestTimeoutMs: 10 })).toThrow('Invalid inbound server timeouts');
    expect(() => limitAeepInboundServerTimes({ headersTimeout: 0, requestTimeout: 0 }, { headersTimeoutMs: 0, requestTimeoutMs: 10 })).toThrow('Invalid inbound server timeouts');
  });

  it('should refuse limits above the defaults, so a huge value cannot in effect switch the limits off', () => {
    const server = { headersTimeout: 0, requestTimeout: 0 };
    expect(() => limitAeepInboundServerTimes(server, { headersTimeoutMs: 10, requestTimeoutMs: Number.MAX_SAFE_INTEGER })).toThrow('Invalid inbound server timeouts');
    expect(() => limitAeepInboundServerTimes(server, { headersTimeoutMs: 30_000, requestTimeoutMs: 30_000 })).toThrow('Invalid inbound server timeouts');
    expect(() => limitAeepInboundServerTimes(server, { headersTimeoutMs: 10_000, requestTimeoutMs: 30_001 })).toThrow('Invalid inbound server timeouts');
    // Nothing was changed by the refused calls.
    expect(server).toEqual({ headersTimeout: 0, requestTimeout: 0 });
    limitAeepInboundServerTimes(server, { headersTimeoutMs: 10_000, requestTimeoutMs: 30_000 });
    expect(server).toEqual({ headersTimeout: 10_000, requestTimeout: 30_000 });
  });

  /** Opens a raw connection, writes `sent` and never finishes, and resolves with what the server wrote before closing. */
  async function stall(sent: string, limits: { headersTimeoutMs: number; requestTimeoutMs: number }) {
    const f = fixture({ timeoutMs: 30_000, receiveTimeoutMs: 30_000 });
    const server = createServer({ connectionsCheckingInterval: 10 }, f.app);
    limitAeepInboundServerTimes(server, limits);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      const socket = connect(port, '127.0.0.1');
      let received = '';
      socket.on('data', (d: Buffer) => { received += d.toString('utf8'); });
      socket.on('error', () => undefined);
      socket.write(sent);
      await once(socket, 'close');
      return { received, f };
    } finally { server.close(); }
  }

  it('should answer 408 and never run the route when the headers arrive too slowly', async () => {
    const { received, f } = await stall(`POST ${grants} HTTP/1.1\r\nHost: x\r\nAuthorization: ${bearer}\r\n`, { headersTimeoutMs: 50, requestTimeoutMs: 100 });
    expect(received).toMatch(/^HTTP\/1\.1 408/);
    expect(f.authenticate).not.toHaveBeenCalled();
    expect(f.observe).not.toHaveBeenCalled();
  });

  it('should cut off a request whose body never finishes, and never reach the core', async () => {
    const body = JSON.stringify({ taskId: 'in-task', fence: 2, issuedAtMs: 1_000_000, signature: 'x' });
    const head = `POST ${grants} HTTP/1.1\r\nHost: x\r\nAuthorization: ${bearer}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`;
    const { f } = await stall(head + body.slice(0, 10), { headersTimeoutMs: 50, requestTimeoutMs: 100 });
    expect(f.observe).not.toHaveBeenCalled();
    expect(f.ledger.readAeepFence('in-task', 1)).toBe('ok');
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

/**
 * AEEP's grant as its sender builds it (IcodeNet/icode-aeep `FactoryInboundSender.sendGrant` and `ed25519Signer`): the
 * body `{ taskId, fence, issuedAtMs, signature }` with no nonce, an Ed25519 signature over the canonical bytes in
 * unpadded base64url, and the bearer credential in `Authorization`. It goes through the real offline checks: the pinned
 * machine identity for the sender and the Ed25519 check for the message, into a ledger kept in a file.
 */
describe('AEEP inbound route: a grant signed as AEEP signs it, end to end', () => {
  const aeep = generateKeyPairSync('ed25519');
  const credential = 'A'.repeat(43);
  const credentialDigest = createHash('sha256').update(credential, 'utf8').digest('hex');
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  function wired() {
    const dir = mkdtempSync(path.join(tmpdir(), 'aeep-inbound-grant-'));
    dirs.push(dir);
    const file = path.join(dir, 'ledger.db');
    const dispatch = makeDispatch('in-task', 1);
    const ledger = new SqliteJobLedger(file, { newId: () => 'job-1' });
    ledgers.push(ledger);
    ledger.reserveAeepDispatch({ taskId: 'in-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const clock = new FakeClock();
    const now = () => clock.nowMs();
    const sender = new PinnedControllerVerifier({ subject: 'aeep-controller', workerId: 'aeep', expiresAt: clock.nowMs() + 3_600_000, credentialDigest }, now);
    const grantCore = new AeepGrantIntakeCore(ledger, new Ed25519GrantAuthenticator(aeep.publicKey), clock);
    const revocationCore = new AeepRevocationCore(ledger, { verify: async (m) => m.signature === signRevocation(m) }, clock);
    const observe = vi.spyOn(grantCore, 'observe');
    const app = express();
    app.use(createAeepInboundRouter({ revocations: revocationCore, grants: grantCore, authenticate: machineSenderCheck(sender, 'aeep-controller', now) }));
    const call = vi.fn(async () => {});
    const effect: AeepEffectPort = { readiness: () => ({ ready: true }), steps: ['push-ref', 'open-pull-request'], call };
    const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, effect, new FakeClock());
    const grant = (over: Partial<Omit<AeepGrantMessage, 'signature'>> = {}) => {
      const base = { taskId: 'in-task', fence: 2, issuedAtMs: clock.nowMs(), ...over };
      return { ...base, signature: signBytes(null, Buffer.from(canonicalGrantBytes(base), 'utf8'), aeep.privateKey).toString('base64url') };
    };
    const post = (body: unknown, auth = 'Bearer ' + credential) => request(app).post(grants).set('Authorization', auth).send(body as object);
    return { file, dispatch, ledger, clock, observe, call, gateway, grant, post, revocationCore };
  }

  it('should record the grant, and then the fence refuses the older generation before any call', async () => {
    const w = wired();
    await w.post(w.grant()).expect(200, { status: 'recorded' });
    expect(await w.gateway.attempt(w.dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
    expect(w.call).not.toHaveBeenCalled();
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('stale');
    expect(w.ledger.readAeepFence('in-task', 2)).toBe('ok');
  });

  it('should keep the recorded generation after the ledger is reopened', async () => {
    const w = wired();
    await w.post(w.grant({ fence: 5 })).expect(200, { status: 'recorded' });
    w.ledger.close();
    const reopened = new SqliteJobLedger(w.file, { newId: () => 'job-2' });
    ledgers.push(reopened);
    expect(reopened.readAeepFence('in-task', 4)).toBe('stale');
    expect(reopened.readAeepFence('in-task', 5)).toBe('ok');
  });

  it('should answer recorded to a replay of the same grant and leave the fence where it was', async () => {
    const w = wired();
    const body = w.grant({ fence: 3 });
    await w.post(body).expect(200, { status: 'recorded' });
    await w.post(body).expect(200, { status: 'recorded' });
    expect(w.ledger.readAeepFence('in-task', 2)).toBe('stale');
    expect(w.ledger.readAeepFence('in-task', 3)).toBe('ok');
  });

  it('should refuse an older grant that arrives after a newer one, and keep the newer one', async () => {
    const w = wired();
    await w.post(w.grant({ fence: 3 })).expect(200, { status: 'recorded' });
    await w.post(w.grant({ fence: 2 })).expect(409, { status: 'refused', reason: 'stale-grant' });
    expect(w.ledger.readAeepFence('in-task', 3)).toBe('ok');
  });

  it('should refuse a grant covered by a revocation and never clear the revocation', async () => {
    const w = wired();
    const base = { taskId: 'in-task', fence: 2, nonce: 'n-1', issuedAtMs: w.clock.nowMs() };
    expect(await w.revocationCore.revoke({ ...base, signature: signRevocation(base) })).toMatchObject({ status: 'acknowledged' });
    await w.post(w.grant({ fence: 2 })).expect(409, { status: 'refused', reason: 'revoked' });
    expect(w.ledger.readAeepFence('in-task', 2)).toBe('revoked');
  });

  it('should answer 422 for a correctly signed grant dated more than 5 minutes from the gateway clock', async () => {
    const w = wired();
    await w.post(w.grant({ issuedAtMs: w.clock.nowMs() - AEEP_GRANT_MAX_SKEW_MS - 1 })).expect(422, { status: 'rejected', reason: 'stale-message' });
    await w.post(w.grant({ issuedAtMs: w.clock.nowMs() + AEEP_GRANT_MAX_SKEW_MS + 1 })).expect(422, { status: 'rejected', reason: 'stale-message' });
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 401 for a grant whose generation was raised after signing, and record nothing', async () => {
    const w = wired();
    await w.post({ ...w.grant({ fence: 2 }), fence: 9 }).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 401 without reaching the core when the signature is right but the bearer credential is wrong', async () => {
    const w = wired();
    await w.post(w.grant(), 'Bearer ' + 'B'.repeat(43)).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(w.observe).not.toHaveBeenCalled();
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 400 for a grant carrying a nonce, because AEEP sends none and the body takes exact keys', async () => {
    const w = wired();
    await w.post({ ...w.grant(), nonce: 'n-1' }).expect(400, { status: 'rejected', reason: 'invalid' });
    expect(w.observe).not.toHaveBeenCalled();
  });
});

describe('AEEP inbound route: a revocation signed as AEEP signs it, end to end (issue #105, "Revocation route")', () => {
  const aeep = generateKeyPairSync('ed25519');
  const credential = 'A'.repeat(43);
  const credentialDigest = createHash('sha256').update(credential, 'utf8').digest('hex');
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

  /** A file ledger with generation 1 reserved, both real Ed25519 checks built from AEEP's one public key read as PEM text, the pinned
   * machine identity check, and a gateway whose first call can be held open until the test lets it go. */
  function wired() {
    const dir = mkdtempSync(path.join(tmpdir(), 'aeep-inbound-revocation-'));
    dirs.push(dir);
    const dispatch = makeDispatch('in-task', 1);
    const ledger = new SqliteJobLedger(path.join(dir, 'ledger.db'), { newId: () => 'job-1' });
    ledgers.push(ledger);
    ledger.reserveAeepDispatch({ taskId: 'in-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const clock = new FakeClock();
    const now = () => clock.nowMs();
    const sender = new PinnedControllerVerifier({ subject: 'aeep-controller', workerId: 'aeep', expiresAt: clock.nowMs() + 3_600_000, credentialDigest }, now);
    const aeepKey = aeepSignerPublicKeyFromPem(aeep.publicKey.export({ type: 'spki', format: 'pem' }).toString());
    const revocationCore = new AeepRevocationCore(ledger, new Ed25519RevocationAuthenticator(aeepKey), clock);
    const grantCore = new AeepGrantIntakeCore(ledger, new Ed25519GrantAuthenticator(aeepKey), clock);
    const revoke = vi.spyOn(revocationCore, 'revoke');
    const app = express();
    app.use(createAeepInboundRouter({ revocations: revocationCore, grants: grantCore, authenticate: machineSenderCheck(sender, 'aeep-controller', now) }));
    let release: () => void = () => undefined;
    const held = new Promise<void>(resolve => { release = resolve; });
    let entered: () => void = () => undefined;
    const firstCallStarted = new Promise<void>(resolve => { entered = resolve; });
    const call = vi.fn(async () => { entered(); await held; });
    const effect: AeepEffectPort = { readiness: () => ({ ready: true }), steps: ['push-ref', 'open-pull-request'], call };
    const gateway = new AeepPrGateway(ledger, { permitsCreation: async () => true }, effect, new FakeClock());
    const revocation = (over: Partial<Omit<AeepRevocationMessage, 'signature'>> = {}) => {
      const base = { taskId: 'in-task', fence: 1, nonce: 'nonce-1', issuedAtMs: clock.nowMs(), ...over };
      return { ...base, signature: signBytes(null, Buffer.from(canonicalRevocationBytes(base), 'utf8'), aeep.privateKey).toString('base64url') };
    };
    const grantSignature = (fence: number) =>
      signBytes(null, Buffer.from(canonicalGrantBytes({ taskId: 'in-task', fence, issuedAtMs: clock.nowMs() }), 'utf8'), aeep.privateKey).toString('base64url');
    const post = (body: unknown, auth = 'Bearer ' + credential) => request(app).post(revocations).set('Authorization', auth).send(body as object);
    return { dispatch, ledger, clock, revoke, call, gateway, revocation, grantSignature, post, release, firstCallStarted };
  }

  it('should acknowledge with no effect started, and then no new effect starts for that generation', async () => {
    const w = wired();
    await w.post(w.revocation()).expect(200, { status: 'acknowledged', effect: 'no-effect-started', replayed: false });
    expect(await w.gateway.attempt(w.dispatch, 'job-1', commit)).toEqual({ outcome: 'denied', reason: 'fence-refused', callsMade: 0 });
    expect(w.call).not.toHaveBeenCalled();
    expect(w.ledger.readAeepEffect(w.dispatch.key)).toBeUndefined();
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('revoked');
  });

  it('should acknowledge that an effect may be in flight when it lands during a call, and the effect makes no further call', async () => {
    const w = wired();
    const attempt = w.gateway.attempt(w.dispatch, 'job-1', commit);
    await w.firstCallStarted;
    await w.post(w.revocation()).expect(200, { status: 'acknowledged', effect: 'effect-may-be-in-flight', replayed: false });
    w.release();
    expect(await attempt).toEqual({ outcome: 'unresolved', reason: 'revoked-between-calls', callsMade: 1 });
    expect(w.call).toHaveBeenCalledTimes(1);
    expect(w.ledger.readAeepEffect(w.dispatch.key)).toMatchObject({ fence: 1, endReason: 'revoked' });
  });

  it('should acknowledge a repeat with the same nonce as replayed, and the fence stays revoked', async () => {
    const w = wired();
    await w.post(w.revocation()).expect(200, { status: 'acknowledged', effect: 'no-effect-started', replayed: false });
    await w.post(w.revocation()).expect(200, { status: 'acknowledged', effect: 'no-effect-started', replayed: true });
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('revoked');
  });

  it('should answer 401 and revoke nothing for a revocation whose nonce or generation was changed after signing', async () => {
    const w = wired();
    await w.post({ ...w.revocation(), nonce: 'nonce-2' }).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    await w.post({ ...w.revocation({ fence: 1 }), fence: 9 }).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 401 and revoke nothing when a grant signature from the same key is presented as a revocation', async () => {
    const w = wired();
    await w.post({ ...w.revocation(), signature: w.grantSignature(1) }).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 422 for a correctly signed revocation dated more than 5 minutes from the gateway clock, and revoke nothing', async () => {
    const w = wired();
    await w.post(w.revocation({ issuedAtMs: w.clock.nowMs() - AEEP_REVOCATION_MAX_SKEW_MS - 1 })).expect(422, { status: 'rejected', reason: 'stale-message' });
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });

  it('should answer 401 without reaching the core when the signature is right but the bearer credential is wrong', async () => {
    const w = wired();
    await w.post(w.revocation(), 'Bearer ' + 'B'.repeat(43)).expect(401, { status: 'rejected', reason: 'unauthenticated' });
    expect(w.revoke).not.toHaveBeenCalled();
    expect(w.ledger.readAeepFence('in-task', 1)).toBe('ok');
  });
});
