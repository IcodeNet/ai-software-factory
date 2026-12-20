import fs from 'node:fs';
import path from 'node:path';
import type { CommandRunner, RunOptions } from '../lib/run-command';
import { runOrThrow } from '../lib/run-command';

export type VcsProvider = 'none' | 'github' | 'azure_devops';

export interface GitSettings {
  repoPath: string;
  baseBranch: string;
  provider: VcsProvider;
  token?: string;
  /** Defaults keep commits made before the setting existed looking the same. */
  author?: { name: string; email: string };
}

export const DEFAULT_COMMIT_AUTHOR = { name: 'AI Software Factory', email: 'factory@users.noreply.local' };

/**
 * Git reads extra config from GIT_CONFIG_* env vars (git 2.31+). Using env keeps tokens out of argv,
 * where any process listing could read them. 'none' uses whatever remote the clone has (a local bare repo in demos).
 */
export function gitAuthEnv(settings: GitSettings, baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const quiet = { ...baseEnv, GIT_TERMINAL_PROMPT: '0' };
  if (!settings.token || settings.provider === 'none') return quiet;
  const basic = Buffer.from(settings.provider === 'github' ? `x-access-token:${settings.token}` : `:${settings.token}`).toString('base64');
  const host = settings.provider === 'github' ? 'https://github.com/' : 'https://dev.azure.com/';
  return { ...quiet, GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${host}.extraHeader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}` };
}

export class GitWorkspace {
  constructor(
    private readonly settings: GitSettings,
    private readonly runner: CommandRunner,
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  get baseRef(): string {
    return `origin/${this.settings.baseBranch}`;
  }

  private git(args: string[], cwd: string, timeoutMs = 120_000) {
    const options: RunOptions = { cwd, env: gitAuthEnv(this.settings, this.baseEnv), timeoutMs };
    return runOrThrow(this.runner, 'git', args, options);
  }

  /** Clones on first start when the repo dir is empty, as on Container Apps where /repos is an EmptyDir. */
  async ensureClone(repoUrl: string | undefined): Promise<void> {
    if (!repoUrl) return;
    const hasGitDir = fs.existsSync(path.join(this.settings.repoPath, '.git'));
    if (hasGitDir) return;
    fs.mkdirSync(path.dirname(path.resolve(this.settings.repoPath)), { recursive: true });
    await this.git(['clone', '--branch', this.settings.baseBranch, repoUrl, this.settings.repoPath], path.dirname(path.resolve(this.settings.repoPath)), 600_000);
  }

  /** -B resets a branch left over from an earlier run, so retries start from the base branch. */
  async create(workspacePath: string, branchName: string): Promise<void> {
    await this.git(['fetch', 'origin', this.settings.baseBranch], this.settings.repoPath);
    await this.git(['worktree', 'prune'], this.settings.repoPath);
    await this.git(['worktree', 'add', '--force', '-B', branchName, workspacePath, this.baseRef], this.settings.repoPath);
  }

  /**
   * A detached checkout of the base branch with no branch of its own, for a run that only reads the code. A folder or
   * worktree entry left at the path by a crashed run is cleared first. Returns the commit it checked out.
   */
  async createReadOnly(workspacePath: string): Promise<string> {
    await this.git(['fetch', 'origin', this.settings.baseBranch], this.settings.repoPath);
    if (fs.existsSync(workspacePath)) await this.remove(workspacePath);
    await this.git(['worktree', 'prune'], this.settings.repoPath);
    await this.git(['worktree', 'add', '--force', '--detach', workspacePath, this.baseRef], this.settings.repoPath);
    return (await this.git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
  }

  /** What a read-only run left behind: every changed or new file git can see (ignored files are not listed), and a moved HEAD. */
  async readOnlyChanges(workspacePath: string, head: string): Promise<string[]> {
    const status = await this.git(['status', '--porcelain', '--untracked-files=all'], workspacePath);
    const files = status.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.slice(3));
    const now = (await this.git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    return now === head ? files : [...files, `HEAD moved from ${head.slice(0, 12)} to ${now.slice(0, 12)}`];
  }

  async createFromBranch(workspacePath: string, branchName: string, fromRemoteBranch: string): Promise<void> {
    await this.git(['fetch', 'origin', this.settings.baseBranch], this.settings.repoPath);
    const found = await this.runner('git', ['ls-remote', '--exit-code', '--heads', 'origin', fromRemoteBranch], { cwd: this.settings.repoPath, env: gitAuthEnv(this.settings, this.baseEnv), timeoutMs: 120_000 });
    if (found.exitCode !== 0) throw new Error(`branch ${fromRemoteBranch} is not on the remote`);
    await this.git(['fetch', 'origin', `+refs/heads/${fromRemoteBranch}:refs/remotes/origin/${fromRemoteBranch}`], this.settings.repoPath);
    await this.git(['worktree', 'prune'], this.settings.repoPath);
    await this.git(['worktree', 'add', '--force', '-B', branchName, workspacePath, `origin/${fromRemoteBranch}`], this.settings.repoPath);
  }

  /** The commit the branch started from (where it meets the base branch) and the commit it is at now, for the pull request's provenance. */
  async commitIds(workspacePath: string): Promise<{ base: string; head: string }> {
    const head = (await this.git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim();
    const base = (await this.git(['merge-base', 'HEAD', this.baseRef], workspacePath)).stdout.trim();
    return { base, head };
  }

  /** Staging first makes new files show up in the diff. */
  async diffAgainstBase(workspacePath: string): Promise<string> {
    await this.git(['add', '-A'], workspacePath);
    /** Fixed output options, so repository config (an external diff, textconv, colour, other prefixes) cannot change what the checks read. */
    const result = await this.git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', this.baseRef], workspacePath);
    return result.stdout;
  }

  async commitAll(workspacePath: string, message: string): Promise<boolean> {
    await this.git(['add', '-A'], workspacePath);
    const status = await this.git(['status', '--porcelain'], workspacePath);
    if (status.stdout.trim() === '') return false;
    const author = this.settings.author ?? DEFAULT_COMMIT_AUTHOR;
    /** Git prefers GIT_AUTHOR_* and GIT_COMMITTER_* over user.* config, and a parent git hook exports them, so they are set here too. */
    const identity = { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_COMMITTER_NAME: author.name, GIT_COMMITTER_EMAIL: author.email };
    const env = { ...gitAuthEnv(this.settings, this.baseEnv), ...identity };
    await runOrThrow(this.runner, 'git', ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`, 'commit', '--no-verify', '-m', message], { cwd: workspacePath, env, timeoutMs: 120_000 });
    return true;
  }

  /** Reads the remote back after the push, so a branch someone else moved in between is never reported as delivered. */
  async push(workspacePath: string, localBranch: string, remoteBranch: string): Promise<void> {
    const local = (await this.git(['rev-parse', localBranch], workspacePath)).stdout.trim();
    await this.git(['push', '--force-with-lease', 'origin', `${localBranch}:refs/heads/${remoteBranch}`], workspacePath);
    const remote = (await this.git(['ls-remote', 'origin', `refs/heads/${remoteBranch}`], workspacePath)).stdout.split(/\s/)[0] ?? '';
    if (remote !== local) throw new Error(`push check failed: origin/${remoteBranch} is at ${remote || 'nothing'}, not the pushed commit ${local}`);
  }

  /** AEEP one-shot publication primitive. No overwrite or automatic retry.
   * Git enforces the absent target ref through an explicit lease; the caller must
   * provide current authoritative job/fence permission. This does not atomically
   * fence HQ/DB changes across a remote Git request. No existing workflow uses it. */
  async publishAeepCreateOnly(workspacePath: string, dispatchKey: string, baseSha: string, headSha: string,
    permits: () => Promise<boolean>, signal?: AbortSignal): Promise<'observed' | 'occupied' | 'denied' | 'uncertain'> {
    if (!/^[a-f0-9]{64}$/.test(dispatchKey) || !/^[a-f0-9]{40}$/.test(baseSha) ||
        !/^[a-f0-9]{40}$/.test(headSha) || headSha === baseSha || signal?.aborted) return 'denied';
    const target = 'refs/heads/aeep/' + dispatchKey;
    const base = 'refs/heads/' + this.settings.baseBranch;
    if (target === base) return 'denied';
    const destination = async () => {
      const fetch = (await this.git(['remote', 'get-url', '--all', 'origin'], workspacePath)).stdout.trim().split('\n');
      const push = (await this.git(['remote', 'get-url', '--push', '--all', 'origin'], workspacePath)).stdout.trim().split('\n');
      return fetch.length === 1 && push.length === 1 && fetch[0] && fetch[0] === push[0] ? fetch[0] : undefined;
    };
    const remote = async () => {
      const result = await this.git(['ls-remote', '--heads', 'origin', base, target], workspacePath);
      const refs = new Map<string, string>();
      for (const line of result.stdout.trim().split('\n').filter(Boolean)) {
        const [sha, ref, extra] = line.split(/\s+/);
        if (typeof sha !== 'string' || typeof ref !== 'string' || extra !== undefined ||
            !/^[a-f0-9]{40}$/.test(sha) || (ref !== base && ref !== target) || refs.has(ref))
          throw new Error('Invalid remote ref observation');
        refs.set(ref, sha);
      }
      return refs;
    };
    try {
      const common = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
      const repoDir = fs.realpathSync((await this.git(common, this.settings.repoPath)).stdout.trim());
      const workDir = fs.realpathSync((await this.git(common, workspacePath)).stdout.trim());
      if (repoDir !== workDir || (await this.git(['rev-parse', 'HEAD'], workspacePath)).stdout.trim() !== headSha) return 'denied';
      await this.git(['merge-base', '--is-ancestor', baseSha, headSha], workspacePath);
      const approvedDestination = await destination();
      if (!approvedDestination) return 'denied';
      const before = await remote();
      if (before.get(base) !== baseSha) return 'denied';
      if (before.has(target)) return 'occupied';
      if (signal?.aborted || await permits() !== true || signal?.aborted) return 'denied';
      // The exact empty expected old value is checked by Git's receiving resource.
      // No implicit tracking ref, mutable local branch name or force overwrite.
      if (await destination() !== approvedDestination || signal?.aborted) return 'denied';
      await this.git(['-c', 'remote.origin.mirror=false', '-c', 'push.pushOption=', 'push', '--no-follow-tags',
        '--recurse-submodules=no', '--no-verify', '--no-signed', '--force-with-lease=' + target + ':', 'origin', headSha + ':' + target], workspacePath);
      const after = await remote();
      if (await destination() !== approvedDestination || after.get(target) !== headSha || after.get(base) !== baseSha || signal?.aborted ||
          await permits() !== true || signal?.aborted) return 'uncertain';
      return 'observed';
    } catch { return 'uncertain'; }
  }

  /** `worktree remove --force` already discards changes; when git refuses (a folder it does not know, a broken entry), the folder is deleted and the entry pruned. */
  async remove(workspacePath: string): Promise<void> {
    try {
      await this.git(['worktree', 'remove', '--force', workspacePath], this.settings.repoPath);
    } catch {
      fs.rmSync(workspacePath, { recursive: true, force: true });
      await this.git(['worktree', 'prune'], this.settings.repoPath);
    }
  }
}
