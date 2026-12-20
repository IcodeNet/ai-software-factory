import { describe, expect, it, vi } from 'vitest';
import { sinkContract } from '../../gateway/__mocks__/aeepSinkContract.mock';
import { ok, REPO } from '../../gateway/__mocks__/makeMockAeepWiring.mock';
import type { CommandRunner } from '../../lib/run-command';
import { AEEP_REPAIR_FLAG_MEANINGS, AeepNothingSentError } from '../../gateway/aeep-pr-repair';
import { aeepRepairFlagMarker, createGitHubAeepRepair } from './github-aeep-pr-repair';

const GUIDE = 'https://docs.example.test/aeep-pr-repair-job#what-a-person-does-with-each-flag';
const settings = { repository: REPO, repositoryId: 123, gatewayAuthorId: 9001, flagGuideUrl: GUIDE, trustedDirectory: '/trusted', token: 'fixture-only', timeoutMs: 1000 };
const key = 'a'.repeat(64);

function rawPull(over: { number?: number; headSha?: string; draft?: boolean; state?: string; headRef?: string } = {}) {
  return { number: over.number ?? 1, state: over.state ?? 'open', draft: over.draft ?? true, user: { id: 9001, type: 'Bot', login: 'gw[bot]' },
    base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
    head: { ref: over.headRef ?? 'aeep/' + key, sha: over.headSha ?? 'c'.repeat(40), repo: { id: 123, full_name: REPO } } };
}

/** A fake code host (the HTTP layer) holding one pull request and its comments. */
function fakeHost(initial: { headSha: string; draft: boolean; open: boolean },
  hooks: { afterRead?: (pull: ReturnType<typeof rawPull>) => void; reopen?: 'fail' | 'stays-closed' } = {}) {
  const pull = rawPull({ headSha: initial.headSha, draft: initial.draft, state: initial.open ? 'open' : 'closed' });
  const calls: string[] = [];
  const comments: Array<{ body: string; user: { id: number; type: string } | null }> = [];
  const runner = vi.fn<CommandRunner>(async (_c, args) => {
    const at = args.indexOf('--method');
    const method = args[at + 1] ?? '';
    const endpoint = args[at + 2] ?? '';
    const fields = args.slice(at + 3);
    calls.push(`${method} ${endpoint} ${fields.join(' ')}`.trim());
    if (method === 'GET' && endpoint.endsWith('/pulls/1')) { const snapshot = structuredClone(pull); hooks.afterRead?.(pull); return ok(snapshot); }
    if (method === 'PATCH' && endpoint.endsWith('/pulls/1') && fields[1] === 'state=open' && hooks.reopen === 'fail') return { exitCode: 1, stdout: '', stderr: 'error' };
    if (method === 'PATCH' && endpoint.endsWith('/pulls/1') && fields[1] === 'state=open' && hooks.reopen === 'stays-closed') return ok(pull);
    if (method === 'PATCH' && endpoint.endsWith('/pulls/1')) { pull.state = fields[1] === 'state=closed' ? 'closed' : 'open'; return ok(pull); }
    if (method === 'GET' && endpoint.includes('/pulls?')) return ok(pull.state === 'open' ? [pull, rawPull({ number: 2, headRef: 'feature/x' })] : []);
    if (method === 'GET' && endpoint.includes('/comments')) return ok(comments);
    if (method === 'POST' && endpoint.includes('/comments')) { comments.push({ body: fields[1]?.slice(5) ?? '', user: { id: 9001, type: 'Bot' } }); return ok({}); }
    return { exitCode: 1, stdout: '', stderr: 'error' };
  });
  return { runner, calls, pull, comments };
}

describe('GitHub AEEP repair sink (shared sink contract, fake HTTP layer)', () => {
  sinkContract(state => createGitHubAeepRepair(settings, fakeHost(state).runner).sink);

  it('should send no close request when a guard refuses', async () => {
    const host = fakeHost({ headSha: 'e'.repeat(40), draft: true, open: true });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    await sink.close({ number: 1, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true });
    expect(host.calls.some(c => c.startsWith('PATCH'))).toBe(false);
  });

  it.each([
    ['the read fails', (method: string) => (method === 'GET' ? { exitCode: 1, stdout: '', stderr: 'timeout' } : undefined)],
    ['the read answers something that is not a pull request', (method: string) => (method === 'GET' ? ok({ unexpected: true }) : undefined)],
  ])('should say nothing was sent, and send no close request, when %s', async (_name, fail) => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    const inner = host.runner.getMockImplementation() as CommandRunner;
    const runner = vi.fn<CommandRunner>(async (cmd, args, options) => fail(args[args.indexOf('--method') + 1] ?? '') ?? inner(cmd, args, options));
    const { sink } = createGitHubAeepRepair(settings, runner);
    await expect(sink.close({ number: 1, reason: 'unresolved-after-window', expectedHeadSha: 'c'.repeat(40), requireDraft: true })).rejects.toBeInstanceOf(AeepNothingSentError);
    expect(runner.mock.calls.some(c => c[1].includes('PATCH'))).toBe(false);
  });

  it('should throw an ordinary error, not "nothing sent", when the close request itself fails', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    const inner = host.runner.getMockImplementation() as CommandRunner;
    const runner = vi.fn<CommandRunner>(async (cmd, args, options) => (args.includes('PATCH') ? { exitCode: 1, stdout: '', stderr: 'timeout' } : inner(cmd, args, options)));
    const { sink } = createGitHubAeepRepair(settings, runner);
    const failure = await sink.close({ number: 1, reason: 'unresolved-after-window', expectedHeadSha: 'c'.repeat(40), requireDraft: true }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AeepNothingSentError);
    expect(runner.mock.calls.filter(c => c[1].includes('PATCH'))).toHaveLength(1);
  });

  it('should throw an ordinary error when the close request is answered with something that is not a pull request', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    const inner = host.runner.getMockImplementation() as CommandRunner;
    const runner = vi.fn<CommandRunner>(async (cmd, args, options) => (args.includes('PATCH') ? ok({ unexpected: true }) : inner(cmd, args, options)));
    const failure = await createGitHubAeepRepair(settings, runner).sink.close({ number: 1, reason: 'unresolved-after-window', expectedHeadSha: 'c'.repeat(40), requireDraft: true }).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect(failure).not.toBeInstanceOf(AeepNothingSentError);
  });

  it('should reopen and skip when the head moves between the re-read and the close', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true }, { afterRead: p => { p.head.sha = 'd'.repeat(40); } });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    expect(await sink.close({ number: 1, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true })).toBe('skipped-changed');
    expect(host.calls.filter(c => c.startsWith('PATCH'))).toEqual([expect.stringContaining('state=closed'), expect.stringContaining('state=open')]);
    expect(host.pull.state).toBe('open');
  });

  it('should flag the pull request for a person when the reopen request fails', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true }, { afterRead: p => { p.head.sha = 'd'.repeat(40); }, reopen: 'fail' });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    expect(await sink.close({ number: 1, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true })).toBe('skipped-changed');
    expect(host.pull.state).toBe('closed');
    expect(host.comments).toHaveLength(1);
    expect(host.comments[0]?.body).toContain(aeepRepairFlagMarker('reopen-failed'));
  });

  it('should flag the pull request when the reopen answer does not show it open', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true }, { afterRead: p => { p.head.sha = 'd'.repeat(40); }, reopen: 'stays-closed' });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    expect(await sink.close({ number: 1, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true })).toBe('skipped-changed');
    expect(host.comments.map(c => c.body)).toEqual([expect.stringContaining(aeepRepairFlagMarker('reopen-failed'))]);
  });

  it('should report a reopen as done only when the answer shows the pull request open', async () => {
    const closed = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: false });
    expect(await createGitHubAeepRepair(settings, closed.runner).sink.reopen(1)).toBe(true);
    expect(closed.pull.state).toBe('open');
    const stuck = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: false }, { reopen: 'stays-closed' });
    expect(await createGitHubAeepRepair(settings, stuck.runner).sink.reopen(1)).toBe(false);
    const failing = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: false }, { reopen: 'fail' });
    expect(await createGitHubAeepRepair(settings, failing.runner).sink.reopen(1)).toBe(false);
  });

  it('should reopen and skip when it is marked ready between the re-read and the close', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true }, { afterRead: p => { p.draft = false; } });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    expect(await sink.close({ number: 1, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true })).toBe('skipped-changed');
    expect(host.pull.state).toBe('open');
  });
});

describe('GitHub AEEP repair listing and flags', () => {
  it('should list only open pull requests on aeep/ heads', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    const list = await createGitHubAeepRepair(settings, host.runner).source.listOpenAeepPullRequests();
    expect(list).toEqual([expect.objectContaining({ number: 1, draft: true, headSha: 'c'.repeat(40), author: { id: 9001, type: 'Bot', login: 'gw[bot]' },
      head: { ref: 'aeep/' + key, repositoryId: 123, repository: REPO } })]);
  });

  it('should fail the listing when the host fails, so the run ends with no action', async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ exitCode: 1, stdout: '', stderr: 'x' }));
    await expect(createGitHubAeepRepair(settings, runner).source.listOpenAeepPullRequests()).rejects.toThrow();
  });

  it('should flag once per pull request and reason', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    await sink.flag(1, 'not-a-draft');
    await sink.flag(1, 'not-a-draft');
    expect(host.comments).toHaveLength(1);
    expect(host.comments[0]?.body).toContain(aeepRepairFlagMarker('not-a-draft'));
    await sink.flag(1, 'unknown-key');
    expect(host.comments).toHaveLength(2);
  });

  it('should write the plain-English meaning and a link to the flag table in the comment', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    await createGitHubAeepRepair(settings, host.runner).sink.flag(1, 'foreign-author-key-active');
    expect(host.comments[0]?.body).toContain(AEEP_REPAIR_FLAG_MEANINGS['foreign-author-key-active']);
    expect(host.comments[0]?.body).toContain(GUIDE);
    expect(host.comments[0]?.body).toContain('(reason: foreign-author-key-active)');
  });

  it('should ignore a marker typed by anyone but the gateway account and still flag', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    host.comments.push({ body: aeepRepairFlagMarker('not-a-draft'), user: { id: 5, type: 'User' } });
    host.comments.push({ body: aeepRepairFlagMarker('not-a-draft'), user: { id: 9001, type: 'User' } });
    host.comments.push({ body: aeepRepairFlagMarker('not-a-draft'), user: null });
    await createGitHubAeepRepair(settings, host.runner).sink.flag(1, 'not-a-draft');
    expect(host.comments).toHaveLength(4);
  });

  it('should find the marker on a later page of comments and not flag again', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    for (let i = 0; i < 150; i += 1) host.comments.push({ body: 'chat', user: { id: 5, type: 'User' } });
    host.comments.push({ body: aeepRepairFlagMarker('not-a-draft'), user: { id: 9001, type: 'Bot' } });
    await createGitHubAeepRepair(settings, host.runner).sink.flag(1, 'not-a-draft');
    expect(host.comments).toHaveLength(151);
  });

  it('should fail, and post nothing, when there are too many comments to check for an existing flag', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true });
    for (let i = 0; i < 1000; i += 1) host.comments.push({ body: 'chat', user: { id: 5, type: 'User' } });
    await expect(createGitHubAeepRepair(settings, host.runner).sink.flag(1, 'not-a-draft')).rejects.toThrow('too many comments');
    expect(host.comments).toHaveLength(1000);
  });

  it('should reject invalid settings', () => {
    expect(() => createGitHubAeepRepair({ ...settings, gatewayAuthorId: 0 }, vi.fn())).toThrow('Invalid PR repair configuration');
    expect(() => createGitHubAeepRepair({ ...settings, flagGuideUrl: 'http://x.test/a' }, vi.fn())).toThrow('Invalid PR repair configuration');
    expect(() => createGitHubAeepRepair({ ...settings, trustedDirectory: 'rel' }, vi.fn())).toThrow('Invalid PR repair configuration');
  });
});

describe('GitHub AEEP repair listing pages and malformed entries', () => {
  const bot = { id: 9001, type: 'Bot', login: 'gw[bot]' };
  const entry = (number: number) => ({ ...rawPull({ number, headRef: 'aeep/' + number.toString(16).padStart(64, '0') }), user: bot });
  /** A host that serves `total` open pull requests on `aeep/` heads, 100 to a page, and records which pages were asked for. */
  function pagedHost(total: number, tweak: (n: number) => unknown = entry) {
    const pages: number[] = [];
    const runner = vi.fn<CommandRunner>(async (_c, args) => {
      const endpoint = args[args.indexOf('--method') + 2] ?? '';
      const page = Number(/[?&]page=(\d+)/.exec(endpoint)?.[1] ?? '1');
      pages.push(page);
      const from = (page - 1) * 100;
      return ok(Array.from({ length: Math.max(0, Math.min(100, total - from)) }, (_v, i) => tweak(from + i + 1)));
    });
    return { runner, pages };
  }

  it('should list pull requests past the first page', async () => {
    const host = pagedHost(250);
    const list = await createGitHubAeepRepair(settings, host.runner).source.listOpenAeepPullRequests();
    expect(list).toHaveLength(250);
    expect(host.pages).toEqual([1, 2, 3]);
  });

  it('should fail the listing at the cap of 10 full pages instead of acting on a partial list', async () => {
    const host = pagedHost(1000);
    await expect(createGitHubAeepRepair(settings, host.runner).source.listOpenAeepPullRequests()).rejects.toThrow('too many open pull requests');
    expect(host.pages).toHaveLength(10);
  });

  it('should list 999 pull requests, one short of the cap', async () => {
    const host = pagedHost(999);
    expect(await createGitHubAeepRepair(settings, host.runner).source.listOpenAeepPullRequests()).toHaveLength(999);
  });

  it('should list an unparseable aeep/ entry as malformed and still list the rest', async () => {
    const host = pagedHost(3, n => (n === 2 ? { ...entry(2), user: undefined } : entry(n)));
    const list = await createGitHubAeepRepair(settings, host.runner).source.listOpenAeepPullRequests();
    expect(list.map(p => [p.number, p.malformed])).toEqual([[1, undefined], [2, true], [3, undefined]]);
  });

  it('should list an unparseable entry with no usable number under number 0', async () => {
    const host = pagedHost(1, () => ({ head: { ref: 'aeep/' + 'a'.repeat(64) } }));
    const list = await createGitHubAeepRepair(settings, host.runner).source.listOpenAeepPullRequests();
    expect(list).toEqual([expect.objectContaining({ number: 0, malformed: true })]);
  });
});
