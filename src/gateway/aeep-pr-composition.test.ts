import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { BOT_ID, HEAD_SHA, REPO, makeDispatch, makeFakeHost } from './__mocks__/makeMockAeepWiring.mock';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { CHECK_EVERY_MS } from '../scan/wire';
import { AEEP_INBOUND_BASE_PATH } from './aeep-inbound-http';
import { AEEP_STARTUP_CHECK_ATTEMPTS, AEEP_STARTUP_CHECK_BACKOFF_MS, aeepInboundRouters, composeAeepPrGateway, createLedgerPendingSource, type AeepCompositionOptions, type AeepGatewayHost, type AeepOrderSource } from './aeep-pr-composition';

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

/** The inbound sender check and message checks, faked: one invented bearer credential and one invented signature. */
const fakeInbound = (): NonNullable<AeepGatewayHost['inbound']> => ({
  sender: { verify: vi.fn(async (credential: string) => credential === 'fixture-sender' ? { subject: 'aeep-controller', workerId: 'aeep', expiresAt: Number.MAX_SAFE_INTEGER } : undefined) },
  senderSubject: 'aeep-controller',
  grants: { verify: async (m) => m.signature === 'fixture-signature' },
  revocations: { verify: async (m) => m.signature === 'fixture-signature' },
});

/** An app with whatever inbound routes the composition hands out, mounted as the gateway mounts them. */
function appWith(result: ReturnType<typeof composeAeepPrGateway>) {
  const app = express();
  for (const router of aeepInboundRouters(result)) app.use(router);
  return app;
}

function rig(opts: { enabled?: boolean; authorId?: number | undefined; host?: Partial<AeepGatewayHost> | 'none'; accountId?: number | undefined; noLedger?: boolean; startupRetry?: AeepCompositionOptions['startupRetry']; accountIds?: Array<number | undefined | 'throw'>; nowMs?: () => number } = {}) {
  const dispatch = makeDispatch();
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: 'wire-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const fake = makeFakeHost();
  const orders: AeepOrderSource = { find: vi.fn(async () => ({ dispatch, jobId: 'job-1', headSha: HEAD_SHA })) };
  const creationAuthority = { permitsCreation: vi.fn(async () => true) };
  const observationAuthority = { permitsRead: vi.fn(async () => true) };
  const sequence = [...(opts.accountIds ?? [])];
  const repairAccountId = vi.fn(async () => {
    if (sequence.length > 0) { const next = sequence.length > 1 ? sequence.shift() : sequence[0]; if (next === 'throw') throw new Error('offline'); return next; }
    return 'accountId' in opts ? opts.accountId : BOT_ID;
  });
  const host: AeepGatewayHost | undefined = opts.host === 'none' ? undefined : {
    runner: fake.runner,
    provider: { repository: REPO, repositoryId: 123, baseBranch: 'main', trustedDirectory: '/trusted', timeoutMs: 1000, flagGuideUrl: 'https://docs.example.test/aeep-pr-repair-job' },
    credentials: { effect: 'fixture-effect', observer: 'fixture-observer', repair: 'fixture-repair' },
    creationAuthority, observationAuthority, orders, repairAccountId, inbound: fakeInbound(), ...opts.host };
  const log = logger();
  const result = composeAeepPrGateway({ enabled: 'enabled' in opts ? opts.enabled as boolean : true, gatewayAuthorId: 'authorId' in opts ? opts.authorId : BOT_ID,
    ledger: opts.noLedger ? undefined : ledger, host, tickEveryMs: CHECK_EVERY_MS, logger: log, nowMs: opts.nowMs,
    // No real waiting in tests unless a test asks for it.
    startupRetry: opts.startupRetry ?? { sleep: async () => undefined } });
  return { dispatch, ledger, fake, orders, creationAuthority, observationAuthority, repairAccountId, host, log, result };
}

describe('AEEP composition with the switch off', () => {
  it.each([false, 'true', 1, undefined, null])('should register nothing and call nothing when enabled is %j', (enabled) => {
    const r = rig({ enabled: enabled as unknown as boolean });
    expect(r.result).toEqual({ status: 'off' });
    expect(r.fake.runner).not.toHaveBeenCalled();
    expect(r.repairAccountId).not.toHaveBeenCalled();
    expect(r.orders.find).not.toHaveBeenCalled();
    expect(r.log.error).not.toHaveBeenCalled();
    expect(r.log.info).not.toHaveBeenCalled();
  });

  it('should mount no inbound route when off', async () => {
    const r = rig({ enabled: false });
    expect(aeepInboundRouters(r.result)).toEqual([]);
    await request(appWith(r.result)).post(`${AEEP_INBOUND_BASE_PATH}/revocations`).set('Authorization', 'Bearer fixture-sender')
      .send({ taskId: 'wire-task', fence: 1, nonce: 'n-1', issuedAtMs: 1, signature: 'fixture-signature' }).expect(404);
    expect(r.ledger.readAeepFence('wire-task', 1)).toBe('ok');
  });

  it('should not even read a missing author id or host when off', () => {
    expect(composeAeepPrGateway({ enabled: false, gatewayAuthorId: undefined, ledger: undefined, host: undefined, tickEveryMs: CHECK_EVERY_MS, logger: logger() })).toEqual({ status: 'off' });
  });
});

describe('AEEP composition fails closed when the switch is on', () => {
  it.each([
    ['no author id', { authorId: undefined }, 'AEEP_GATEWAY_AUTHOR_ID'],
    ['an author id of zero', { authorId: 0 }, 'AEEP_GATEWAY_AUTHOR_ID'],
    ['a fractional author id', { authorId: 1.5 }, 'AEEP_GATEWAY_AUTHOR_ID'],
    ['no job ledger', { noLedger: true }, 'job ledger'],
    ['no host', { host: 'none' as const }, 'host (credentials, authority checks and orders)'],
    ['no repair credential', { host: { credentials: { effect: 'e', observer: 'o' } } }, 'repair credential'],
    ['a blank repair credential', { host: { credentials: { effect: 'e', observer: 'o', repair: '  ' } } }, 'repair credential'],
    ['no effect credential', { host: { credentials: { observer: 'o', repair: 'r' } } }, 'effect credential'],
    ['no observer credential', { host: { credentials: { effect: 'e', repair: 'r' } } }, 'observer credential'],
    ['no creation authority', { host: { creationAuthority: undefined } }, 'creation authority check'],
    ['no observation authority', { host: { observationAuthority: undefined } }, 'observation authority check'],
    ['no order source', { host: { orders: undefined } }, 'order source'],
    ['no inbound sender check', { host: { inbound: undefined } }, 'inbound sender check (revocation and grant routes)'],
    ['a blank sender subject', { host: { inbound: { ...fakeInbound(), senderSubject: ' ' } } }, 'inbound sender check (revocation and grant routes)'],
    ['no inbound sender verifier', { host: { inbound: { ...fakeInbound(), sender: undefined as never } } }, 'inbound sender check (revocation and grant routes)'],
    ['no inbound grant check', { host: { inbound: { ...fakeInbound(), grants: undefined as never } } }, 'inbound grant signature check'],
    ['no inbound revocation check', { host: { inbound: { ...fakeInbound(), revocations: undefined as never } } }, 'inbound revocation signature check'],
    ['an inbound timeout of zero', { host: { inbound: { ...fakeInbound(), timeoutMs: 0 } } }, 'valid inbound timeout (1 to 30,000 milliseconds)'],
    ['an inbound timeout over 30 seconds', { host: { inbound: { ...fakeInbound(), timeoutMs: 30_001 } } }, 'valid inbound timeout (1 to 30,000 milliseconds)'],
    ['an inbound receive timeout of zero', { host: { inbound: { ...fakeInbound(), receiveTimeoutMs: 0 } } }, 'valid inbound receive timeout (1 millisecond up to the inbound timeout)'],
    ['an inbound receive timeout over the default deadline', { host: { inbound: { ...fakeInbound(), receiveTimeoutMs: 5001 } } }, 'valid inbound receive timeout (1 millisecond up to the inbound timeout)'],
    ['an inbound receive timeout over the given deadline', { host: { inbound: { ...fakeInbound(), timeoutMs: 100, receiveTimeoutMs: 101 } } }, 'valid inbound receive timeout (1 millisecond up to the inbound timeout)'],
    ['an inbound limit of zero requests at once', { host: { inbound: { ...fakeInbound(), maxInFlight: 0 } } }, 'valid inbound limit on requests at once (1 to 64)'],
    ['an inbound limit over 64 requests at once', { host: { inbound: { ...fakeInbound(), maxInFlight: 65 } } }, 'valid inbound limit on requests at once (1 to 64)'],
  ])('should log and register nothing with %s', async (_name, opts, missing) => {
    const r = rig(opts);
    expect(r.result).toMatchObject({ status: 'failed-closed' });
    expect((r.result as { missing: string[] }).missing).toContain(missing);
    expect(r.log.error).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(r.log.error.mock.calls)).not.toContain('fixture-');
    expect(r.fake.runner).not.toHaveBeenCalled();
    expect(r.repairAccountId).not.toHaveBeenCalled();
    expect(r.ledger.listAeepRepairJobs()).toEqual([]);
  });

  it('should hand the host\'s limit on requests at once to the mounted route', async () => {
    let release!: () => void;
    const held = new Promise<void>(r => { release = r; });
    const inbound = fakeInbound();
    const verify = vi.fn(async () => { await held; return { subject: 'aeep-controller', workerId: 'aeep', expiresAt: Number.MAX_SAFE_INTEGER }; });
    const r = rig({ host: { inbound: { ...inbound, sender: { verify }, maxInFlight: 1 } } });
    const app = appWith(r.result);
    const body = { taskId: 'wire-task', fence: 2, issuedAtMs: Date.now(), signature: 'fixture-signature' };
    const first = request(app).post(`${AEEP_INBOUND_BASE_PATH}/grants`).set('Authorization', 'Bearer fixture-sender').send(body).then(res => res.status);
    await vi.waitFor(() => expect(verify).toHaveBeenCalledTimes(1));
    await request(app).post(`${AEEP_INBOUND_BASE_PATH}/grants`).set('Authorization', 'Bearer fixture-sender').send(body).expect('Retry-After', '1').expect(503);
    expect(verify).toHaveBeenCalledTimes(1);
    release();
    expect(await first).toBe(200);
    if (r.result.status === 'on') r.result.stop();
  });

  it('should mount no inbound route when a piece is missing', () => {
    expect(aeepInboundRouters(rig({ host: 'none' }).result)).toEqual([]);
  });

  it('should fail closed, not throw, when a provider setting is invalid', () => {
    const r = rig({ host: { provider: { repository: 'not a slug', repositoryId: 123, baseBranch: 'main', trustedDirectory: '/trusted', timeoutMs: 1000, flagGuideUrl: 'https://docs.example.test/x' } } });
    expect(r.result).toEqual({ status: 'failed-closed', missing: ['valid provider settings'] });
    expect(r.fake.runner).not.toHaveBeenCalled();
  });
});

describe('AEEP composition with the switch on and a fake host', () => {
  it('should wire everything, run the start-up check and register the repair task on the tick', async () => {
    const r = rig();
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(r.repairAccountId).not.toHaveBeenCalled();
    await r.result.tick();
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
    expect(r.log.info).toHaveBeenCalledWith({ authorId: BOT_ID }, expect.stringContaining('repair job is registered'));
    // The registered task listed the open pull requests on the fake host: a read, with a credential.
    expect(r.fake.calls.some(c => c.method === 'GET' && c.endpoint.includes('/pulls?'))).toBe(true);
    await r.result.tick();
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
    r.result.stop();
  });

  it('should open the draft through the gateway entry once the check has passed', async () => {
    const r = rig();
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('unresolved');
    expect(r.fake.state.pull).toMatchObject({ draft: true });
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
    r.result.stop();
  });

  it('should acknowledge a revocation on the mounted route, and then no new effect starts for that generation', async () => {
    const r = rig({ nowMs: () => 1_700_000_000_000 });
    if (r.result.status !== 'on') throw new Error('expected on');
    await request(appWith(r.result)).post(`${AEEP_INBOUND_BASE_PATH}/revocations`).set('Authorization', 'Bearer fixture-sender')
      .send({ taskId: 'wire-task', fence: 1, nonce: 'n-1', issuedAtMs: 1_700_000_000_000, signature: 'fixture-signature' })
      .expect(200, { status: 'acknowledged', effect: 'no-effect-started', replayed: false });
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('denied');
    expect(r.fake.state.pull).toBeUndefined();
    expect(r.fake.state.refs.size).toBe(0);
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toBeUndefined();
    r.result.stop();
  });

  it('should record a grant on the mounted route, and refuse a caller without the sender credential', async () => {
    const r = rig({ nowMs: () => 1_700_000_000_000 });
    const grant = { taskId: 'wire-task', fence: 2, issuedAtMs: 1_700_000_000_000, signature: 'fixture-signature' };
    await request(appWith(r.result)).post(`${AEEP_INBOUND_BASE_PATH}/grants`).set('Authorization', 'Bearer someone-else').send(grant)
      .expect(401, { status: 'rejected', reason: 'unauthenticated' });
    await request(appWith(r.result)).post(`${AEEP_INBOUND_BASE_PATH}/grants`).set('Authorization', 'Bearer fixture-sender').send(grant)
      .expect(200, { status: 'recorded' });
    expect(r.ledger.readAeepFence('wire-task', 1)).toBe('stale');
    if (r.result.status === 'on') r.result.stop();
  });

  it('should stamp the gateway effect with the one clock the repair job reads', async () => {
    const r = rig({ nowMs: () => 1_700_000_000_000 });
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA);
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toMatchObject({ startedAtMs: 1_700_000_000_000, endedAtMs: 1_700_000_000_000 });
    r.result.stop();
  });

  it('should look at an unresolved dispatch with its order, through the observer, on the tick', async () => {
    const r = rig();
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA);
    r.fake.state.pull = { ...r.fake.state.pull, user: { id: BOT_ID, type: 'Bot', login: 'gateway[bot]' } };
    await r.result.tick();
    expect(r.orders.find).toHaveBeenCalledWith(r.dispatch.key);
    expect(r.observationAuthority.permitsRead).toHaveBeenCalled();
    expect(r.ledger.listAeepRepairJobs()[0]).toMatchObject({ state: 'bound', boundPullRequestNumber: 12 });
    r.result.stop();
  });
});

describe('AEEP start-up check on the repair credential', () => {
  it.each([['a different account', 4242], ['an unreadable account', undefined]])('should refuse the repair task and block creation for %s', async (_name, accountId) => {
    const r = rig({ accountId });
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.tick();
    expect(await r.result.ready()).toBe(false);
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ expected: BOT_ID }), expect.stringContaining('refused to start'));
    expect(r.fake.runner).not.toHaveBeenCalled();
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    expect(r.fake.runner).not.toHaveBeenCalled();
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toBeUndefined();
    expect(r.ledger.listAeepRepairJobs()).toEqual([]);
  });

  it('should refuse when the account lookup throws', async () => {
    const r = rig({ host: { repairAccountId: async () => { throw new Error('offline'); } } });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.ready()).toBe(false);
    expect(r.fake.runner).not.toHaveBeenCalled();
  });

  it('should read the account from the code host by default and compare it with the author id', async () => {
    const calls: string[][] = [];
    const runner = vi.fn(async (_c: string, args: string[]) => { calls.push(args); return { exitCode: 0, stdout: JSON.stringify(args.at(-1) === 'user' ? { id: 4242 } : []), stderr: '' }; });
    const r = rig({ host: { runner, repairAccountId: undefined } });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.ready()).toBe(false);
    expect(calls).toEqual([['api', '--hostname', 'github.com', '--method', 'GET', 'user']]);
    const ok = rig({ host: { runner: vi.fn(async (_c: string, args: string[]) => ({ exitCode: 0, stdout: JSON.stringify(args.at(-1) === 'user' ? { id: BOT_ID } : []), stderr: '' })), repairAccountId: undefined } });
    if (ok.result.status !== 'on') throw new Error('expected on');
    expect(await ok.result.ready()).toBe(true);
    ok.result.stop();
  });

  it('should pass the one author id to the observer and the repair adapter', async () => {
    const r = rig({ authorId: 77, accountId: 77 });
    if (r.result.status !== 'on') throw new Error('expected on');
    // A pull request by the account 9001 is foreign when the author id is 77, so the repair job does not trust it.
    r.fake.state.pull = { number: 5, state: 'open', draft: true, user: { id: BOT_ID, type: 'Bot', login: 'g' }, body: '', base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
      head: { ref: 'aeep/' + r.dispatch.key, sha: HEAD_SHA, repo: { id: 123, full_name: REPO } } };
    await r.result.tick();
    expect(r.fake.calls.some(c => c.method === 'PATCH')).toBe(true);
    r.result.stop();
  });
});

describe('AEEP start-up check: retry for a transient failure, none for a mismatch', () => {
  const sleeps = () => { const delays: number[] = []; return { delays, sleep: async (ms: number) => { delays.push(ms); } }; };

  it('should try 3 times, waiting 5 and then 30 seconds, by default', () => {
    expect(AEEP_STARTUP_CHECK_ATTEMPTS).toBe(3);
    expect(AEEP_STARTUP_CHECK_BACKOFF_MS).toEqual([5_000, 30_000]);
  });

  it.each([['an unreadable account', undefined], ['a lookup that throws', 'throw' as const]])('should recover after two failures from %s, then register the job and allow creation', async (_name, failure) => {
    const wait = sleeps();
    const r = rig({ accountIds: [failure, failure, BOT_ID], startupRetry: wait });
    if (r.result.status !== 'on') throw new Error('expected on');
    // The first answer is blocked straight away: the check is failed closed while it retries.
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toBeUndefined();
    expect(await r.result.ready()).toBe(true);
    expect(r.repairAccountId).toHaveBeenCalledTimes(3);
    expect(wait.delays).toEqual([5_000, 30_000]);
    expect(r.log.warn).toHaveBeenCalledTimes(2);
    expect(r.log.error).not.toHaveBeenCalled();
    expect(r.log.info).toHaveBeenCalledWith({ authorId: BOT_ID }, expect.stringContaining('repair job is registered'));
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('unresolved');
    r.result.stop();
  });

  it('should stay blocked, with no ledger write and no provider call, while a retry is waiting', async () => {
    let wake: () => void = () => undefined;
    const r = rig({ accountIds: [undefined, BOT_ID], startupRetry: { sleep: () => new Promise<void>(resolve => { wake = resolve; }) } });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    await r.result.tick();
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    expect(r.fake.runner).not.toHaveBeenCalled();
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toBeUndefined();
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
    wake();
    expect(await r.result.ready()).toBe(true);
    expect(r.repairAccountId).toHaveBeenCalledTimes(2);
    r.result.stop();
  });

  it('should give up after 3 attempts, say a restart or a fixed credential is needed, and not try again', async () => {
    const wait = sleeps();
    const r = rig({ accountId: undefined, startupRetry: wait });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.ready()).toBe(false);
    expect(r.repairAccountId).toHaveBeenCalledTimes(3);
    expect(wait.delays).toEqual([5_000, 30_000]);
    expect(r.log.error).toHaveBeenCalledTimes(1);
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ attempts: 3, found: 'unreadable', fix: expect.stringMatching(/restart/) }),
      expect.stringMatching(/refused to start.*until the gateway is restarted/));
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    await r.result.tick();
    expect(r.repairAccountId).toHaveBeenCalledTimes(3);
    expect(r.fake.runner).not.toHaveBeenCalled();
    expect(r.ledger.readAeepEffect(r.dispatch.key)).toBeUndefined();
  });

  it('should not retry a mismatch: one read, no waiting, a clear refusal', async () => {
    const wait = sleeps();
    const r = rig({ accountIds: [4242], startupRetry: wait });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.ready()).toBe(false);
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
    expect(wait.delays).toEqual([]);
    expect(r.log.warn).not.toHaveBeenCalled();
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ expected: BOT_ID, found: 4242 }), expect.stringContaining('refused to start'));
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
  });

  it('should stop retrying the moment a read shows a mismatch', async () => {
    const wait = sleeps();
    const r = rig({ accountIds: [undefined, 4242, BOT_ID], startupRetry: wait });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.ready()).toBe(false);
    expect(r.repairAccountId).toHaveBeenCalledTimes(2);
    expect(wait.delays).toEqual([5_000]);
    expect(r.log.error).toHaveBeenCalledWith(expect.objectContaining({ found: 4242 }), expect.stringContaining('refused to start'));
  });

  it('should not register the job when stopped while the account read is still pending', async () => {
    let answer: (id: number) => void = () => undefined;
    const r = rig({ host: { repairAccountId: () => new Promise<number>(resolve => { answer = resolve; }) } });
    if (r.result.status !== 'on') throw new Error('expected on');
    const first = r.result.ready();
    r.result.stop();
    answer(BOT_ID);
    expect(await first).toBe(false);
    expect(r.log.info).not.toHaveBeenCalled();
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
  });

  it('should honour a smaller number of attempts and a single attempt means no retry', async () => {
    const wait = sleeps();
    const r = rig({ accountId: undefined, startupRetry: { attempts: 1, ...wait } });
    if (r.result.status !== 'on') throw new Error('expected on');
    expect(await r.result.ready()).toBe(false);
    expect(r.repairAccountId).toHaveBeenCalledTimes(1);
    expect(wait.delays).toEqual([]);
  });

  it('should not register the job when stopped before the first check or while a retry waits', async () => {
    const early = rig();
    if (early.result.status !== 'on') throw new Error('expected on');
    early.result.stop();
    await early.result.tick();
    expect(early.repairAccountId).not.toHaveBeenCalled();
    expect(await early.result.entry.attempt(early.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');

    let wake: () => void = () => undefined;
    const waiting = rig({ accountIds: [undefined, BOT_ID], startupRetry: { sleep: () => new Promise<void>(resolve => { wake = resolve; }) } });
    if (waiting.result.status !== 'on') throw new Error('expected on');
    await waiting.result.tick();
    waiting.result.stop();
    wake();
    expect(await waiting.result.ready()).toBe(false);
    expect(waiting.log.info).not.toHaveBeenCalled();
    expect(await waiting.result.entry.attempt(waiting.dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
  });
});

/** Pins that the one `AEEP_GATEWAY_AUTHOR_ID` reaches the observer and the repair adapter, not only the repair policy.
 * The fake host writes pull requests and comments as account 9001, so an author id of 77 differs from it on purpose. */
describe('AEEP the one author id reaches the observer and the repair adapter', () => {
  const OTHER_ID = 77;
  const pullBy = (r: ReturnType<typeof rig>, id: number) => ({ ...r.fake.state.pull, user: { id, type: 'Bot', login: 'g[bot]' } });

  it('should bind a pull request written by the configured author id (observer accepts it)', async () => {
    const r = rig({ authorId: OTHER_ID, accountId: OTHER_ID });
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA);
    r.fake.state.pull = pullBy(r, OTHER_ID);
    await r.result.tick();
    expect(r.ledger.listAeepRepairJobs()[0]).toMatchObject({ state: 'bound', boundPullRequestNumber: 12 });
    r.result.stop();
  });

  it('should not bind a pull request from another account id (observer rejects it)', async () => {
    const r = rig({ authorId: OTHER_ID, accountId: OTHER_ID });
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA);
    // The fake host opened it as account 9001, which is not the configured 77.
    expect(r.fake.state.pull).toMatchObject({ user: { id: BOT_ID } });
    await r.result.tick();
    expect(r.ledger.listAeepRepairJobs()[0]).toMatchObject({ state: 'unresolved' });
    expect(r.ledger.listAeepRepairJobs()[0]?.boundPullRequestNumber).toBeUndefined();
    r.result.stop();
  });

  it('should bind the default account 9001 only when 9001 is the configured id', async () => {
    const r = rig();
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA);
    await r.result.tick();
    expect(r.ledger.listAeepRepairJobs()[0]).toMatchObject({ state: 'bound' });
    r.result.stop();
  });

  it('should treat a pull request from the configured id as the gateway\'s own in the repair plan, so it is neither flagged nor closed as foreign', async () => {
    const r = rig({ authorId: OTHER_ID, accountId: OTHER_ID });
    if (r.result.status !== 'on') throw new Error('expected on');
    await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA);
    r.fake.state.pull = pullBy(r, OTHER_ID);
    await r.result.tick();
    expect(r.ledger.listAeepRepairJobs()[0]).toMatchObject({ state: 'bound' });
    expect(r.fake.comments).toHaveLength(0);
    expect(r.fake.calls.some(c => c.method === 'PATCH')).toBe(false);
    r.result.stop();
  });

  it('should trust a flag comment only from the configured id: with 77 the 9001 comment is not ours, so the flag is posted again', async () => {
    const r = rig({ authorId: OTHER_ID, accountId: OTHER_ID });
    if (r.result.status !== 'on') throw new Error('expected on');
    r.fake.state.pull = { number: 5, state: 'open', draft: false, user: { id: OTHER_ID, type: 'Bot', login: 'g' }, body: '', base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
      head: { ref: 'aeep/' + r.dispatch.key, sha: HEAD_SHA, repo: { id: 123, full_name: REPO } } };
    await r.result.tick();
    await r.result.tick();
    expect(r.fake.comments).toHaveLength(2);
    r.result.stop();
  });

  it('should trust a flag comment from the configured id: with 9001 the flag is posted once', async () => {
    const r = rig();
    if (r.result.status !== 'on') throw new Error('expected on');
    r.fake.state.pull = { number: 5, state: 'open', draft: false, user: { id: BOT_ID, type: 'Bot', login: 'g' }, body: '', base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
      head: { ref: 'aeep/' + r.dispatch.key, sha: HEAD_SHA, repo: { id: 123, full_name: REPO } } };
    await r.result.tick();
    await r.result.tick();
    expect(r.fake.comments).toHaveLength(1);
    r.result.stop();
  });
});

describe('AEEP repair adapter author id', () => {
  it('should post a flag once only when the adapter trusts the account that wrote it', async () => {
    const r = rig();
    if (r.result.status !== 'on') throw new Error('expected on');
    // A pull request that is not a draft is flagged, never closed. The fake host writes the flag as the bot account.
    r.fake.state.pull = { number: 5, state: 'open', draft: false, user: { id: BOT_ID, type: 'Bot', login: 'g' }, body: '', base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
      head: { ref: 'aeep/' + r.dispatch.key, sha: HEAD_SHA, repo: { id: 123, full_name: REPO } } };
    await r.result.tick();
    await r.result.tick();
    expect(r.fake.comments).toHaveLength(1);
    r.result.stop();
  });
});

describe('AEEP pending-dispatch source', () => {
  const orders: AeepOrderSource = { find: async key => ({ dispatch: { key }, jobId: 'j-' + key, headSha: HEAD_SHA }) };
  const jobs = (states: Array<'started' | 'bound' | 'unresolved' | 'revoked' | 'cancelled'>) =>
    ({ listAeepRepairJobs: () => states.map((state, i) => ({ key: 'k' + i + ':' + state, state })) });
  const reconcile = async () => 'bound' as const;

  it('should include only unresolved dispatches and leave out started, bound, revoked and cancelled', async () => {
    const source = createLedgerPendingSource(jobs(['started', 'bound', 'unresolved', 'revoked', 'cancelled', 'unresolved']), orders, reconcile);
    expect((await source.pending()).map(t => t.jobId)).toEqual(['j-k2:unresolved', 'j-k5:unresolved']);
  });

  it('should leave out a started dispatch even when it has an order', async () => {
    const find = vi.fn(orders.find);
    expect(await createLedgerPendingSource(jobs(['started']), { find }, reconcile).pending()).toEqual([]);
    expect(find).not.toHaveBeenCalled();
  });

  it('should leave out a key with no order or whose order lookup throws, and keep the others', async () => {
    const mixed: AeepOrderSource = { find: async key => { if (key.startsWith('k0')) return undefined; if (key.startsWith('k1')) throw new Error('x'); return orders.find(key); } };
    const targets = await createLedgerPendingSource(jobs(['unresolved', 'unresolved', 'unresolved']), mixed, reconcile).pending();
    expect(targets.map(t => t.jobId)).toEqual(['j-k2:unresolved']);
  });

  it('should throw when the ledger cannot be read, so nothing counts as looked at', async () => {
    const source = createLedgerPendingSource({ listAeepRepairJobs: () => { throw new Error('locked'); } }, orders, reconcile);
    await expect(source.pending()).rejects.toThrow('locked');
  });

  it('should read a real ledger: a started dispatch is left out and a finished one is included', async () => {
    const dispatch = makeDispatch();
    const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
    ledger.reserveAeepDispatch({ taskId: 'wire-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const intent = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', repository: REPO, baseSha: dispatch.order.baseSha, headSha: HEAD_SHA };
    expect(ledger.startAeepPrEffect(intent, 'wire-task', 1, 1000)).toBe('started');
    const source = createLedgerPendingSource(ledger, orders, reconcile);
    expect(await source.pending()).toEqual([]);
    ledger.endAeepPrEffect(dispatch.key, 2000, 'completed');
    expect((await source.pending()).length).toBe(1);
    ledger.close();
  });
});

describe('AEEP composition: a branch left behind by a revocation after the push', () => {
  const MIN = 60_000;
  // The fence is revoked after the branch is created and before the pull request is opened (the fourth authority check).
  async function strand(clock: { t: number }, over: Parameters<typeof rig>[0] = {}) {
    const r = rig({ nowMs: () => clock.t, ...over });
    if (r.result.status !== 'on') throw new Error('expected on');
    let checks = 0;
    r.creationAuthority.permitsCreation.mockImplementation(async () => { checks += 1; if (checks === 4) r.ledger.revokeAeepFence('wire-task', 1, 'n-1', clock.t); return true; });
    expect(await r.result.entry.attempt(r.dispatch, 'job-1', HEAD_SHA)).toBe('unresolved');
    expect(r.fake.state.pull).toBeUndefined();
    expect([...r.fake.state.refs.keys()]).toEqual([`refs/heads/aeep/${r.dispatch.key}`]);
    return { r, result: r.result };
  }

  it('should delete the stray branch on a tick after the stray window, and not before', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { r, result } = await strand(clock);
    await result.tick(); // the start-up check and the first run: too young
    clock.t += 25 * MIN - 1;
    await result.tick();
    expect(r.fake.state.refs.size).toBe(1);
    clock.t += 1;
    await result.tick();
    expect(r.fake.state.refs.size).toBe(0);
    expect(r.fake.calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
    result.stop();
  });

  it('should keep the branch when the head is not the approved commit and someone else pushed it', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { r, result } = await strand(clock);
    r.fake.state.pushers.set(`refs/heads/aeep/${r.dispatch.key}`, [{ id: 5, type: 'User' }]);
    r.orders.find = vi.fn(async () => ({ dispatch: r.dispatch, jobId: 'job-1', headSha: 'e'.repeat(40) }));
    clock.t += 30 * MIN;
    await result.tick();
    expect(r.fake.state.refs.size).toBe(1);
    expect(r.log.warn).toHaveBeenCalledWith({ branches: [expect.objectContaining({ reason: 'head-not-pushed-by-gateway' })] }, 'AEEP repair needs a person to look at some branches');
    result.stop();
  });

  it('should delete on the order\'s approved head even when the push record names someone else', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { r, result } = await strand(clock);
    r.fake.state.pushers.set(`refs/heads/aeep/${r.dispatch.key}`, [{ id: 5, type: 'User' }]);
    clock.t += 30 * MIN;
    await result.tick();
    expect(r.orders.find).toHaveBeenCalledWith(r.dispatch.key);
    expect(r.fake.state.refs.size).toBe(0);
    result.stop();
  });

  it('should keep the branch while a person has an open pull request on it', async () => {
    const clock = { t: 1_700_000_000_000 };
    const { r, result } = await strand(clock);
    r.fake.state.pull = { number: 99, state: 'open', draft: true, user: { id: 5, type: 'User', login: 'person' }, base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
      head: { ref: `aeep/${r.dispatch.key}`, sha: HEAD_SHA, repo: { id: 123, full_name: REPO } } };
    clock.t += 30 * MIN;
    await result.tick();
    expect(r.fake.state.refs.size).toBe(1);
    result.stop();
  });
});
