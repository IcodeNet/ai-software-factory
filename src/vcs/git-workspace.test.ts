import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCommand, runOrThrow } from '../lib/run-command';
import { GitWorkspace } from './git-workspace';

/** Uses a real bare "origin" in a temp dir so worktree, diff, commit and push run against git itself. */
describe('GitWorkspace', () => {
  let root: string;
  let clone: string;
  let workspace: GitWorkspace;
  const git = (args: string[], cwd: string) => runOrThrow(runCommand, 'git', args, { cwd });

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-git-'));
    const origin = path.join(root, 'origin.git');
    clone = path.join(root, 'clone');
    await git(['init', '--bare', '-b', 'main', origin], root);
    await git(['clone', origin, clone], root);
    fs.writeFileSync(path.join(clone, 'README.md'), '# demo\n');
    await git(['add', '.'], clone);
    await git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-m', 'init'], clone);
    await git(['push', 'origin', 'main'], clone);
    workspace = new GitWorkspace({ repoPath: clone, baseBranch: 'main', provider: 'none' }, runCommand);
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('should create a worktree, diff new files, commit and push to a quarantine branch when used end to end', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'proj-1');
    await workspace.create(workspacePath, 'ai-factory/proj-1');
    fs.writeFileSync(path.join(workspacePath, 'greet.ts'), 'export const greet = () => "hi";\n');

    const diff = await workspace.diffAgainstBase(workspacePath);
    const committed = await workspace.commitAll(workspacePath, 'feat(PROJ-1): greet');
    await workspace.push(workspacePath, 'ai-factory/proj-1', 'quarantine/proj-1');
    await workspace.remove(workspacePath);
    const remoteBranches = await git(['ls-remote', '--heads', 'origin'], clone);

    expect(diff).toContain('+export const greet = () => "hi";');
    expect(committed).toBe(true);
    expect(remoteBranches.stdout).toContain('refs/heads/quarantine/proj-1');
    expect(fs.existsSync(workspacePath)).toBe(false);
  });

  it('should report the commit the branch started from and its current commit when the work is committed', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'proj-ids');
    await workspace.create(workspacePath, 'ai-factory/proj-ids');
    const start = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    fs.writeFileSync(path.join(workspacePath, 'ids.txt'), 'x\n');
    await workspace.commitAll(workspacePath, 'feat(PROJ-IDS): ids');
    const head = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();

    const ids = await workspace.commitIds(workspacePath);
    await workspace.remove(workspacePath);

    expect(ids).toEqual({ base: start, head });
    expect(ids.base).not.toBe(ids.head);
  });

  it('should keep the a/ and b/ prefixes and no colour when the repository config asks for other diff output', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'proj-config');
    await workspace.create(workspacePath, 'ai-factory/proj-config');
    fs.writeFileSync(path.join(workspacePath, 'my file.txt'), 'x\n');
    await git(['config', 'diff.noprefix', 'true'], clone);
    await git(['config', 'color.diff', 'always'], clone);

    const diff = await workspace.diffAgainstBase(workspacePath).finally(async () => {
      await git(['config', '--unset', 'diff.noprefix'], clone);
      await git(['config', '--unset', 'color.diff'], clone);
    });
    await workspace.remove(workspacePath);

    expect(diff.split('\n')[0]).toBe('diff --git a/my file.txt b/my file.txt');
  });

  it('should replace a stale folder and report no changes when a read-only checkout is made where one already exists', async () => {
    const workspacePath = path.join(clone, '.worktrees', '.plan', 'proj-stale');
    fs.mkdirSync(workspacePath, { recursive: true });
    fs.writeFileSync(path.join(workspacePath, 'left-over.txt'), 'from a crashed run\n');

    const head = await workspace.createReadOnly(workspacePath);
    const changes = await workspace.readOnlyChanges(workspacePath, head);
    await workspace.remove(workspacePath);

    expect(changes).toEqual([]);
    expect(fs.existsSync(workspacePath)).toBe(false);
  });

  it('should list a new untracked file and a moved HEAD when a read-only run changed its checkout', async () => {
    const workspacePath = path.join(clone, '.worktrees', '.plan', 'proj-dirty');
    const head = await workspace.createReadOnly(workspacePath);
    fs.writeFileSync(path.join(workspacePath, 'notes.md'), 'x\n');
    await git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '--allow-empty', '-m', 'sneaky'], workspacePath);

    const changes = await workspace.readOnlyChanges(workspacePath, head);
    await workspace.remove(workspacePath);

    expect(changes).toEqual(['notes.md', expect.stringMatching(/^HEAD moved from /)]);
  });

  it('should delete the folder when git does not know it as a worktree', async () => {
    const stray = path.join(clone, '.worktrees', 'not-a-worktree');
    fs.mkdirSync(stray, { recursive: true });

    await workspace.remove(stray);

    expect(fs.existsSync(stray)).toBe(false);
  });

  it('should fail the push when the remote branch is moved to another commit right after it', async () => {
    const hook = path.join(root, 'origin.git', 'hooks', 'post-receive');
    fs.writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do git update-ref "$ref" refs/heads/main; done\n', { mode: 0o755 });
    const workspacePath = path.join(clone, '.worktrees', 'proj-moved');
    await workspace.create(workspacePath, 'ai-factory/proj-moved');
    fs.writeFileSync(path.join(workspacePath, 'moved.ts'), 'export const moved = 1;\n');
    await workspace.commitAll(workspacePath, 'feat(PROJ-M): moved');

    const pushed = workspace.push(workspacePath, 'ai-factory/proj-moved', 'ai-factory/proj-moved');

    await expect(pushed).rejects.toThrow(/push check failed: origin\/ai-factory\/proj-moved is at [0-9a-f]{40}, not the pushed commit [0-9a-f]{40}/);
    fs.rmSync(hook);
    await workspace.remove(workspacePath);
  });

  it('publishes an exact AEEP commit only into an absent generation ref, never overwriting it', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'aeep-once');
    await workspace.create(workspacePath, 'aeep-local/once');
    const base = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    fs.writeFileSync(path.join(workspacePath, 'once.txt'), 'first');
    await workspace.commitAll(workspacePath, 'first');
    const first = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    const key = '8'.repeat(64);
    expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, first, async () => false)).toBe('denied');
    expect((await git(['ls-remote', '--heads', 'origin', 'refs/heads/aeep/' + key], clone)).stdout).toBe('');
    expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, first, async () => true)).toBe('observed');
    fs.writeFileSync(path.join(workspacePath, 'once.txt'), 'second');
    await workspace.commitAll(workspacePath, 'second');
    const second = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, second, async () => true)).toBe('occupied');
    expect((await git(['ls-remote', '--heads', 'origin', 'refs/heads/aeep/' + key], clone)).stdout).toContain(first);
    expect(await workspace.publishAeepCreateOnly(workspacePath, '9'.repeat(64), base, first, async () => true)).toBe('denied');
    await workspace.remove(workspacePath);
  });

  it('treats revoked authority after an accepted AEEP publication as uncertain, never retries', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'aeep-uncertain');
    await workspace.create(workspacePath, 'aeep-local/uncertain');
    const base = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    fs.writeFileSync(path.join(workspacePath, 'uncertain.txt'), 'first');
    await workspace.commitAll(workspacePath, 'first');
    const head = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    let calls = 0;
    const key = 'a'.repeat(64);
    expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, head, async () => ++calls === 1)).toBe('uncertain');
    expect(calls).toBe(2);
    expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, head, async () => { throw new Error('must not retry'); })).toBe('occupied');
    await workspace.remove(workspacePath);
  });

  it('rejects a target ref created concurrently after preflight; the receiving ref is not overwritten', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'aeep-race');
    await workspace.create(workspacePath, 'aeep-local/race');
    const base = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    fs.writeFileSync(path.join(workspacePath, 'race.txt'), 'candidate');
    await workspace.commitAll(workspacePath, 'candidate');
    const head = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    const key = 'b'.repeat(64), ref = 'refs/heads/aeep/' + key;
    expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, head, async () => {
      await git(['update-ref', ref, base], path.join(root, 'origin.git'));
      return true;
    })).toBe('uncertain');
    const remote = (await git(['ls-remote', '--heads', 'origin', ref], clone)).stdout;
    expect(remote).toContain(base);
    expect(remote).not.toContain(head);
    await workspace.remove(workspacePath);
  });

  it('does not follow tags, invoke a local pre-push hook, or publish to a different configured push URL', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'aeep-config');
    await workspace.create(workspacePath, 'aeep-local/config');
    const base = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    fs.writeFileSync(path.join(workspacePath, 'config.txt'), 'candidate');
    await workspace.commitAll(workspacePath, 'candidate');
    const head = (await git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    const key = 'c'.repeat(64), ref = 'refs/heads/aeep/' + key;
    const other = path.join(root, 'other.git');
    const hook = path.join(clone, '.git', 'hooks', 'pre-push');
    const marker = path.join(root, 'hook-ran');
    try {
      await git(['init', '--bare', '-b', 'main', other], root);
      await git(['config', 'remote.origin.pushurl', other], clone);
      expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, head, async () => true)).toBe('denied');
      expect((await git(['show-ref'], other).catch(() => ({ stdout: '' }))).stdout).toBe('');
      await git(['config', '--unset', 'remote.origin.pushurl'], clone);
      await git(['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'tag', '-a', 'aeep-unapproved-tag', '-m', 'not authorised', head], workspacePath);
      await git(['config', 'push.followTags', 'true'], clone);
      fs.writeFileSync(hook, '#!/bin/sh\ntouch "' + marker + '"\nexit 1\n', { mode: 0o755 });
      expect(await workspace.publishAeepCreateOnly(workspacePath, key, base, head, async () => true)).toBe('observed');
      expect((await git(['ls-remote', '--tags', 'origin'], clone)).stdout).not.toContain('aeep-unapproved-tag');
      expect(fs.existsSync(marker)).toBe(false);
      expect((await git(['ls-remote', '--heads', 'origin', ref], clone)).stdout).toContain(head);
    } finally {
      await git(['config', '--unset-all', 'remote.origin.pushurl'], clone).catch(() => undefined);
      await git(['config', '--unset', 'push.followTags'], clone).catch(() => undefined);
      await git(['tag', '-d', 'aeep-unapproved-tag'], clone).catch(() => undefined);
      fs.rmSync(hook, { force: true });
      await workspace.remove(workspacePath);
    }
  });

  it('should clone the repository when the repo path is empty and a URL is given', async () => {
    const target = path.join(root, 'fresh', 'target');
    const fresh = new GitWorkspace({ repoPath: target, baseBranch: 'main', provider: 'none' }, runCommand);

    await fresh.ensureClone(path.join(root, 'origin.git'));

    expect(fs.existsSync(path.join(target, 'README.md'))).toBe(true);
  });

  it('should report no commit when the worktree has no changes', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'proj-2');
    await workspace.create(workspacePath, 'ai-factory/proj-2');

    const committed = await workspace.commitAll(workspacePath, 'noop');
    await workspace.remove(workspacePath);

    expect(committed).toBe(false);
  });

  it('should sign commits as the default factory identity when no author is set', async () => {
    const workspacePath = path.join(clone, '.worktrees', 'author-default');
    await workspace.create(workspacePath, 'ai-factory/author-default');
    fs.writeFileSync(path.join(workspacePath, 'a.txt'), 'a\n');
    await workspace.commitAll(workspacePath, 'chore: default author');

    const author = await git(['log', '-1', '--format=%an <%ae>'], workspacePath);
    await workspace.remove(workspacePath);

    expect(author.stdout.trim()).toBe('AI Software Factory <factory@users.noreply.local>');
  });

  it('should sign commits as the configured identity when an author is set', async () => {
    const custom = new GitWorkspace({ repoPath: clone, baseBranch: 'main', provider: 'none', author: { name: 'Acme Bot', email: 'bot@acme.example' } }, runCommand);
    const workspacePath = path.join(clone, '.worktrees', 'author-custom');
    await custom.create(workspacePath, 'ai-factory/author-custom');
    fs.writeFileSync(path.join(workspacePath, 'b.txt'), 'b\n');
    await custom.commitAll(workspacePath, 'chore: custom author');

    const author = await git(['log', '-1', '--format=%an <%ae> | %cn <%ce>'], workspacePath);
    await custom.remove(workspacePath);

    expect(author.stdout.trim()).toBe('Acme Bot <bot@acme.example> | Acme Bot <bot@acme.example>');
  });
});
