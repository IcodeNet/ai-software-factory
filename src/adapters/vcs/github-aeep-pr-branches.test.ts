import { describe, expect, it, vi } from 'vitest';
import { BOT_ID, HEAD_SHA, REPO, makeFakeHost, ok } from '../../gateway/__mocks__/makeMockAeepWiring.mock';
import type { CommandRunner } from '../../lib/run-command';
import { createGitHubAeepRepair } from './github-aeep-pr-repair';

const settings = { repository: REPO, repositoryId: 123, gatewayAuthorId: BOT_ID, flagGuideUrl: 'https://docs.example.test/guide', trustedDirectory: '/trusted', token: 'fixture-only', timeoutMs: 1000 };
const key = 'a'.repeat(64);
const name = `aeep/${key}`;
const ref = `refs/heads/${name}`;

function rig(seed: Array<[string, string]> = [[ref, HEAD_SHA]]) {
  const host = makeFakeHost();
  for (const [r, sha] of seed) host.state.refs.set(r, sha);
  const { branches } = createGitHubAeepRepair(settings, host.runner);
  const sent = (method: string) => host.calls.filter(c => c.method === method);
  return { host, branches, sent };
}

describe('GitHub branch listing (fake code host)', () => {
  it('should list the refs under aeep/ with the commit each points at, and nothing else', async () => {
    const { branches, host } = rig([[ref, HEAD_SHA], ['refs/heads/main', 'c'.repeat(40)], ['refs/heads/feature/x', 'e'.repeat(40)]]);
    expect(await branches.listBranches('aeep/')).toEqual([{ name, headSha: HEAD_SHA }]);
    expect(host.calls[0]).toMatchObject({ method: 'GET', endpoint: `repos/${REPO}/git/matching-refs/heads/aeep/?per_page=100&page=1` });
  });

  it('should refuse a prefix outside aeep/ without any request', async () => {
    const { branches, host } = rig();
    for (const prefix of ['', 'main', 'feature/', 'aeep', 'aeep/../main', 'AEEP/', 'aeep/x y']) await expect(branches.listBranches(prefix)).rejects.toThrow('only aeep/ branches are listed');
    expect(host.calls).toEqual([]);
  });

  it('should read every page, and fail when there may be more than it can read', async () => {
    const many = Array.from({ length: 150 }, (_, i) => [`refs/heads/aeep/${i.toString(16).padStart(64, '0')}`, HEAD_SHA] as [string, string]);
    const r = rig();
    const pages = vi.fn<CommandRunner>(async (_c, args) => {
      const endpoint = args[args.indexOf('--method') + 2] ?? '';
      const page = Number(/&page=(\d+)/.exec(endpoint)?.[1]);
      return ok(many.slice((page - 1) * 100, page * 100).map(([x, sha]) => ({ ref: x, object: { sha, type: 'commit' } })));
    });
    expect(await createGitHubAeepRepair(settings, pages).branches.listBranches('aeep/')).toHaveLength(150);
    expect(pages).toHaveBeenCalledTimes(2);
    const endless = vi.fn<CommandRunner>(async () => ok(Array.from({ length: 100 }, () => ({ ref: ref, object: { sha: HEAD_SHA } }))));
    await expect(createGitHubAeepRepair(settings, endless).branches.listBranches('aeep/')).rejects.toThrow('too many branches');
    expect(endless).toHaveBeenCalledTimes(10);
    expect(r.host.calls).toEqual([]);
  });

  it('should list an unreadable entry with an empty head, so the plan flags it, and skip one with no name', async () => {
    const runner = vi.fn<CommandRunner>(async () => ok([{ ref: ref, object: {} }, { object: { sha: HEAD_SHA } }, null, { ref: 'tags/x', object: { sha: HEAD_SHA } }]));
    expect(await createGitHubAeepRepair(settings, runner).branches.listBranches('aeep/')).toEqual([{ name, headSha: '' }]);
  });

  it('should fail on a provider error or a listing that is not a list', async () => {
    for (const result of [{ exitCode: 1, stdout: '', stderr: 'x' }, ok({ not: 'a list' })]) {
      await expect(createGitHubAeepRepair(settings, vi.fn<CommandRunner>(async () => result)).branches.listBranches('aeep/')).rejects.toThrow();
    }
  });
});

describe('GitHub branch push record (fake code host)', () => {
  it('should return who pushed the branch and where the last push left it', async () => {
    const { branches, host } = rig();
    expect(await branches.readBranchPushes(name)).toEqual({ complete: true, actors: [{ id: BOT_ID, type: 'Bot' }], latestSha: HEAD_SHA });
    expect(host.calls[0]?.endpoint).toBe(`repos/${REPO}/activity?ref=${ref}&per_page=100&direction=desc`);
  });

  it('should show every actor, and not complete when an event has no actor or the record is empty or full', async () => {
    const r = rig();
    r.host.state.pushers.set(ref, [{ id: BOT_ID, type: 'Bot' }, { id: 5, type: 'User' }]);
    expect((await r.branches.readBranchPushes(name)).actors).toEqual([{ id: BOT_ID, type: 'Bot' }, { id: 5, type: 'User' }]);
    r.host.state.pushers.set(ref, [{ id: BOT_ID, type: 'Bot' }, null]);
    expect(await r.branches.readBranchPushes(name)).toMatchObject({ complete: false, actors: [{ id: BOT_ID, type: 'Bot' }] });
    r.host.state.pushers.set(ref, []);
    expect(await r.branches.readBranchPushes(name)).toMatchObject({ complete: false, actors: [], latestSha: '' });
    r.host.state.pushers.set(ref, Array.from({ length: 100 }, () => ({ id: BOT_ID, type: 'Bot' })));
    expect((await r.branches.readBranchPushes(name)).complete).toBe(false);
  });

  it('should take the newest event as the last push, which the code host lists first', async () => {
    const ev = (after: string, id: number) => ({ activity_type: 'push', after, actor: { id, type: 'Bot' } });
    const runner = vi.fn<CommandRunner>(async () => ok([ev('e'.repeat(40), 1), ev('f'.repeat(40), 2), ev('c'.repeat(40), 3)]));
    expect((await createGitHubAeepRepair(settings, runner).branches.readBranchPushes(name)).latestSha).toBe('e'.repeat(40));
  });

  it('should not count an event it cannot read as a push by the gateway', async () => {
    const runner = vi.fn<CommandRunner>(async () => ok([{ activity_type: 'push', after: HEAD_SHA, actor: { id: BOT_ID, type: 'Bot' } }, { weird: true }]));
    expect(await createGitHubAeepRepair(settings, runner).branches.readBranchPushes(name)).toMatchObject({ complete: false });
  });

  it('should refuse any name that is not a gateway branch, with no request', async () => {
    const { branches, host } = rig();
    for (const bad of ['main', 'aeep/foo', `aeep/${key}/x`, `AEEP/${key}`, '']) await expect(branches.readBranchPushes(bad)).rejects.toThrow('only aeep/ branches are read');
    expect(host.calls).toEqual([]);
  });

  it('should fail on a provider error or an answer that is not a list', async () => {
    await expect(createGitHubAeepRepair(settings, vi.fn<CommandRunner>(async () => ok({ x: 1 }))).branches.readBranchPushes(name)).rejects.toThrow('unexpected activity');
    await expect(createGitHubAeepRepair(settings, vi.fn<CommandRunner>(async () => ({ exitCode: 1, stdout: '', stderr: '' }))).branches.readBranchPushes(name)).rejects.toThrow();
  });
});

describe('GitHub branch delete (fake code host)', () => {
  it('should delete the branch and make exactly one DELETE, on the ref endpoint', async () => {
    const r = rig();
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('deleted');
    expect(r.sent('DELETE')).toEqual([{ method: 'DELETE', endpoint: `repos/${REPO}/git/refs/heads/${name}`, fields: [] }]);
    expect(r.host.state.refs.has(ref)).toBe(false);
    expect(r.sent('POST')).toEqual([]);
    expect(r.sent('PATCH')).toEqual([]);
  });

  it('should check the default branch, protection, the head and open pull requests before the delete', async () => {
    const r = rig();
    await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA });
    const order = r.host.calls.map(c => `${c.method} ${c.endpoint.split('?')[0]}`);
    expect(order).toEqual([`GET repos/${REPO}`, `GET repos/${REPO}/branches/${name}`, `GET repos/${REPO}/pulls`, `GET repos/${REPO}/pulls`, `DELETE repos/${REPO}/git/refs/heads/${name}`]);
    expect(r.host.calls[2]?.endpoint).toContain(`head=${REPO.split('/')[0]}:${name}`);
    expect(r.host.calls[3]?.endpoint).toContain(`base=${name}`);
    for (const i of [2, 3]) expect(r.host.calls[i]?.endpoint).toContain('state=open');
  });

  it.each([
    ['a name outside aeep/', 'main', HEAD_SHA],
    ['a name that is not a gateway key', 'aeep/foo', HEAD_SHA],
    ['a nested name', `aeep/${key}/x`, HEAD_SHA],
    ['an upper-case prefix', `AEEP/${key}`, HEAD_SHA],
    ['a head that is not a commit id', name, 'abc'],
    ['an empty head', name, ''],
  ])('should refuse %s, with no request at all', async (_why, branchName, expectedHeadSha) => {
    const r = rig([[ref, HEAD_SHA], ['refs/heads/main', 'c'.repeat(40)]]);
    expect(await r.branches.deleteBranch({ name: branchName, expectedHeadSha })).toBe('skipped-changed');
    expect(r.host.calls).toEqual([]);
    expect(r.host.state.refs.size).toBe(2);
  });

  it('should refuse when the repository default branch has this name', async () => {
    const r = rig();
    r.host.state.defaultBranch = name;
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.sent('DELETE')).toEqual([]);
    expect(r.host.state.refs.has(ref)).toBe(true);
  });

  it('should refuse a protected branch', async () => {
    const r = rig();
    r.host.state.protectedBranches.add(name);
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.sent('DELETE')).toEqual([]);
  });

  it('should refuse a branch that has moved since it was listed', async () => {
    const r = rig();
    r.host.state.refs.set(ref, 'e'.repeat(40));
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.sent('DELETE')).toEqual([]);
  });

  it('should refuse a branch that now has an open pull request', async () => {
    const r = rig();
    r.host.state.pull = { number: 3, state: 'open', head: { ref: name } };
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.sent('DELETE')).toEqual([]);
    r.host.state.pull = { number: 3, state: 'closed', head: { ref: name } };
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('deleted');
  });

  it('should refuse a branch that an open pull request uses as its base (a stacked pull request)', async () => {
    const r = rig();
    r.host.state.pull = { number: 4, state: 'open', head: { ref: 'feature/stacked' }, base: { ref: name } };
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.sent('DELETE')).toEqual([]);
    expect(r.host.state.refs.has(ref)).toBe(true);
    r.host.state.pull = { number: 4, state: 'closed', head: { ref: 'feature/stacked' }, base: { ref: name } };
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('deleted');
  });

  it('should refuse when the base-pull-request answer is not a list, or cannot be read', async () => {
    const r = rig();
    const inner = r.host.runner.getMockImplementation() as CommandRunner;
    const notList = vi.fn<CommandRunner>(async (c, a, o) => (a.some(x => x.includes('&base=')) ? ok({ not: 'a list' }) : inner(c, a, o)));
    expect(await createGitHubAeepRepair(settings, notList).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    const failing = vi.fn<CommandRunner>(async (c, a, o) => (a.some(x => x.includes('&base=')) ? { exitCode: 1, stdout: '', stderr: 'x' } : inner(c, a, o)));
    await expect(createGitHubAeepRepair(settings, failing).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).rejects.toThrow();
    expect(r.host.state.refs.has(ref)).toBe(true);
  });

  it('should refuse when the head-pull-request answer is not a list', async () => {
    const r = rig();
    const inner = r.host.runner.getMockImplementation() as CommandRunner;
    const notList = vi.fn<CommandRunner>(async (c, a, o) => (a.some(x => x.includes('&head=')) ? ok({ not: 'a list' }) : inner(c, a, o)));
    expect(await createGitHubAeepRepair(settings, notList).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.host.state.refs.has(ref)).toBe(true);
  });

  it('should refuse when the repository id is not the configured one, and require the id in the settings', async () => {
    const r = rig();
    r.host.state.repositoryId = 999;
    expect(await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.sent('DELETE')).toEqual([]);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => createGitHubAeepRepair({ ...settings, repositoryId: bad }, vi.fn())).toThrow('Invalid PR repair configuration');
  });

  it('should refuse when the pull request answer is not a list', async () => {
    const r = rig();
    const inner = r.host.runner.getMockImplementation() as CommandRunner;
    const runner = vi.fn<CommandRunner>(async (c, a, o) => (a.some(x => x.includes('/pulls?')) ? ok({ not: 'a list' }) : inner(c, a, o)));
    expect(await createGitHubAeepRepair(settings, runner).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).toBe('skipped-changed');
    expect(r.host.state.refs.has(ref)).toBe(true);
  });

  it('should throw, deleting nothing, when a check cannot be read, and throw when the delete itself fails', async () => {
    const r = rig();
    const inner = r.host.runner.getMockImplementation() as CommandRunner;
    for (const failing of [(a: string[]) => a[a.indexOf('--method') + 2] === `repos/${REPO}`, (a: string[]) => a.some(x => x.includes('/branches/')), (a: string[]) => a.some(x => x.includes('/pulls?'))]) {
      const runner = vi.fn<CommandRunner>(async (c, a, o) => (failing(a) ? { exitCode: 1, stdout: '', stderr: 'x' } : inner(c, a, o)));
      await expect(createGitHubAeepRepair(settings, runner).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).rejects.toThrow();
      expect(r.host.state.refs.has(ref)).toBe(true);
    }
    const lost = vi.fn<CommandRunner>(async (c, a, o) => (a.includes('DELETE') ? { exitCode: 1, stdout: '', stderr: 'timeout' } : inner(c, a, o)));
    await expect(createGitHubAeepRepair(settings, lost).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).rejects.toThrow();
  });

  it('should refuse a branch answer in an unexpected shape', async () => {
    const r = rig();
    const inner = r.host.runner.getMockImplementation() as CommandRunner;
    const runner = vi.fn<CommandRunner>(async (c, a, o) => (a.some(x => x.includes('/branches/')) ? ok({ weird: true }) : inner(c, a, o)));
    await expect(createGitHubAeepRepair(settings, runner).branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA })).rejects.toThrow();
    expect(r.host.state.refs.has(ref)).toBe(true);
  });

  it('should never touch another branch, including the base branch', async () => {
    const r = rig([[ref, HEAD_SHA], ['refs/heads/main', 'c'.repeat(40)], [`refs/heads/aeep/${'b'.repeat(64)}`, HEAD_SHA]]);
    await r.branches.deleteBranch({ name, expectedHeadSha: HEAD_SHA });
    expect([...r.host.state.refs.keys()].sort()).toEqual([`refs/heads/aeep/${'b'.repeat(64)}`, 'refs/heads/main']);
  });
});
