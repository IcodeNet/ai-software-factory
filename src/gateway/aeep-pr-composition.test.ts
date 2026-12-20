import { describe, expect, it, vi } from 'vitest';
import { BOT_ID, HEAD_SHA, REPO, makeDispatch, makeFakeHost } from './__mocks__/makeMockAeepWiring.mock';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { CHECK_EVERY_MS } from '../scan/wire';
import { composeAeepPrGateway, createLedgerPendingSource, type AeepGatewayHost, type AeepOrderSource } from './aeep-pr-composition';

const logger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

function rig(opts: { enabled?: boolean; authorId?: number | undefined; host?: Partial<AeepGatewayHost> | 'none'; accountId?: number | undefined; noLedger?: boolean } = {}) {
  const dispatch = makeDispatch();
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: 'wire-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const fake = makeFakeHost();
  const orders: AeepOrderSource = { find: vi.fn(async () => ({ dispatch, jobId: 'job-1', headSha: HEAD_SHA })) };
  const creationAuthority = { permitsCreation: vi.fn(async () => true) };
  const observationAuthority = { permitsRead: vi.fn(async () => true) };
  const repairAccountId = vi.fn(async () => ('accountId' in opts ? opts.accountId : BOT_ID));
  const host: AeepGatewayHost | undefined = opts.host === 'none' ? undefined : {
    runner: fake.runner,
    provider: { repository: REPO, repositoryId: 123, baseBranch: 'main', trustedDirectory: '/trusted', timeoutMs: 1000, flagGuideUrl: 'https://docs.example.test/aeep-pr-repair-job' },
    credentials: { effect: 'fixture-effect', observer: 'fixture-observer', repair: 'fixture-repair' },
    creationAuthority, observationAuthority, orders, repairAccountId, ...opts.host };
  const log = logger();
  const result = composeAeepPrGateway({ enabled: 'enabled' in opts ? opts.enabled as boolean : true, gatewayAuthorId: 'authorId' in opts ? opts.authorId : BOT_ID,
    ledger: opts.noLedger ? undefined : ledger, host, tickEveryMs: CHECK_EVERY_MS, logger: log });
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
