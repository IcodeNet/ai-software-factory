import { describe, expect, it, vi } from 'vitest';
import { sinkContract } from '../../gateway/__mocks__/aeepSinkContract.mock';
import { ok, REPO } from '../../gateway/__mocks__/makeMockAeepWiring.mock';
import type { CommandRunner } from '../../lib/run-command';
import { aeepRepairFlagMarker, createGitHubAeepRepair } from './github-aeep-pr-repair';

const settings = { repository: REPO, trustedDirectory: '/trusted', token: 'fixture-only', timeoutMs: 1000 };
const key = 'a'.repeat(64);

function rawPull(over: { number?: number; headSha?: string; draft?: boolean; state?: string; headRef?: string } = {}) {
  return { number: over.number ?? 1, state: over.state ?? 'open', draft: over.draft ?? true, user: { id: 9001, type: 'Bot', login: 'gw[bot]' },
    base: { ref: 'main', sha: 'a'.repeat(40), repo: { id: 123, full_name: REPO } },
    head: { ref: over.headRef ?? 'aeep/' + key, sha: over.headSha ?? 'c'.repeat(40), repo: { id: 123, full_name: REPO } } };
}

/** A fake code host (the HTTP layer) holding one pull request and its comments. */
function fakeHost(initial: { headSha: string; draft: boolean; open: boolean }, hooks: { afterRead?: (pull: ReturnType<typeof rawPull>) => void } = {}) {
  const pull = rawPull({ headSha: initial.headSha, draft: initial.draft, state: initial.open ? 'open' : 'closed' });
  const calls: string[] = [];
  const comments: Array<{ body: string }> = [];
  const runner = vi.fn<CommandRunner>(async (_c, args) => {
    const at = args.indexOf('--method');
    const method = args[at + 1] ?? '';
    const endpoint = args[at + 2] ?? '';
    const fields = args.slice(at + 3);
    calls.push(`${method} ${endpoint} ${fields.join(' ')}`.trim());
    if (method === 'GET' && endpoint.endsWith('/pulls/1')) { const snapshot = structuredClone(pull); hooks.afterRead?.(pull); return ok(snapshot); }
    if (method === 'PATCH' && endpoint.endsWith('/pulls/1')) { pull.state = fields[1] === 'state=closed' ? 'closed' : 'open'; return ok(pull); }
    if (method === 'GET' && endpoint.includes('/pulls?')) return ok(pull.state === 'open' ? [pull, rawPull({ number: 2, headRef: 'feature/x' })] : []);
    if (method === 'GET' && endpoint.includes('/comments')) return ok(comments);
    if (method === 'POST' && endpoint.includes('/comments')) { comments.push({ body: fields[1]?.slice(5) ?? '' }); return ok({}); }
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

  it('should reopen and skip when the head moves between the re-read and the close', async () => {
    const host = fakeHost({ headSha: 'c'.repeat(40), draft: true, open: true }, { afterRead: p => { p.head.sha = 'd'.repeat(40); } });
    const { sink } = createGitHubAeepRepair(settings, host.runner);
    expect(await sink.close({ number: 1, reason: 'revoked-or-cancelled', expectedHeadSha: 'c'.repeat(40), requireDraft: true })).toBe('skipped-changed');
    expect(host.calls.filter(c => c.startsWith('PATCH'))).toEqual([expect.stringContaining('state=closed'), expect.stringContaining('state=open')]);
    expect(host.pull.state).toBe('open');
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

  it('should reject invalid settings', () => {
    expect(() => createGitHubAeepRepair({ ...settings, trustedDirectory: 'rel' }, vi.fn())).toThrow('Invalid PR repair configuration');
  });
});
