import path from 'node:path';
import { z } from 'zod';
import type { AeepPrObserver, ObservedPullRequest } from '../../gateway/aeep-pr-binding';
import type { CommandRunner } from '../../lib/run-command';
import { cliEnv } from '../../vcs/pull-request';

const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ref = /^refs\/heads\/aeep\/[a-f0-9]{64}$/;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repositorySchema = z.object({ id: positive, full_name: z.string() });
const author = z.object({ id: positive, type: z.string() });
const side = z.object({ ref: z.string(), sha, repo: repositorySchema });
const observations = z.array(z.object({ number: positive, user: author, base: side, head: side })).max(2);

export interface GitHubAeepObserverSettings {
  repository: string;
  repositoryId: number;
  /** Numeric id of the gateway App's bot account. Only a pull request it opened is accepted. */
  gatewayAuthorId: number;
  baseBranch: string;
  trustedDirectory: string;
  token: string;
  timeoutMs: number;
}

/** One pinned read-only provider adapter. Credential issuance and host integrity are embedding responsibilities. */
export function createGitHubAeepPrObserver(settings: GitHubAeepObserverSettings, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): AeepPrObserver {
  if (!slug.test(settings.repository) || settings.repository.split('/').some(s => s === '.' || s === '..') ||
      settings.repository.length > 200 || !Number.isSafeInteger(settings.repositoryId) || settings.repositoryId < 1 ||
      !Number.isSafeInteger(settings.gatewayAuthorId) || settings.gatewayAuthorId < 1 ||
      typeof settings.baseBranch !== 'string' || !settings.baseBranch.trim() || settings.baseBranch.length > 255 ||
      !path.isAbsolute(settings.trustedDirectory) || typeof settings.token !== 'string' || !settings.token.trim() ||
      !Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs < 1 || settings.timeoutMs > 30_000)
    throw new Error('Invalid PR observation configuration');
  const scope = Object.freeze({ ...settings });
  const childEnv = Object.freeze({ ...cliEnv({ provider: 'github', token: scope.token }, env),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
  return {
    async observe(repository, headRef, signal): Promise<ObservedPullRequest | undefined> {
      if (signal?.aborted || repository !== scope.repository || !ref.test(headRef)) return undefined;
      const branch = headRef.slice('refs/heads/'.length);
      const owner = scope.repository.split('/')[0];
      const endpoint = 'repos/' + scope.repository + '/pulls?state=all&per_page=2&head=' + encodeURIComponent(owner + ':' + branch);
      try {
        const response = await runner('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint],
          { cwd: scope.trustedDirectory, timeoutMs: scope.timeoutMs, env: childEnv });
        if (response.exitCode !== 0 || signal?.aborted || response.stdout.length > 1_000_000) return undefined;
        const parsed = observations.safeParse(JSON.parse(response.stdout));
        if (!parsed.success || parsed.data.length !== 1) return undefined;
        const pr = parsed.data[0];
        if (!pr || pr.user.id !== scope.gatewayAuthorId || pr.user.type !== 'Bot' || pr.base.repo.id !== scope.repositoryId || pr.head.repo.id !== scope.repositoryId ||
            pr.base.repo.full_name !== scope.repository || pr.head.repo.full_name !== scope.repository ||
            pr.base.ref !== scope.baseBranch || pr.head.ref !== branch || pr.base.sha === pr.head.sha) return undefined;
        return { repository: scope.repository, headRepository: scope.repository, headRef,
          baseSha: pr.base.sha, headSha: pr.head.sha, number: pr.number };
      } catch { return undefined; }
    },
  };
}
