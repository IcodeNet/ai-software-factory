import path from 'node:path';
import { z } from 'zod';
import type { AeepPrObserver, ObservedPullRequest } from '../../gateway/aeep-pr-binding';
import type { AeepSettlementObserver } from '../../gateway/aeep-settlement';
import type { CommandRunner } from '../../lib/run-command';
import { cliEnv } from '../../vcs/pull-request';

const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ref = /^refs\/heads\/aeep\/[a-f0-9]{64}$/;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repositorySchema = z.object({ id: positive, full_name: z.string() });
const author = z.object({ id: positive, type: z.string() });
const maxObservations = 10;
const side = z.object({ ref: z.string(), sha, repo: repositorySchema });
const observation = z.object({ number: positive, state: z.string(), user: author, base: side, head: side });
/** Cheap, safe selection fields only. A malformed entry that fails this is ignored and can never be selected. */
const selector = z.object({ state: z.literal('open'), user: author });

export interface GitHubAeepObserverSettings {
  repository: string;
  repositoryId: number;
  /** Numeric id of the gateway App's bot account, the account named `<app-slug>[bot]`. Only a pull request it opened
   * is accepted. A GitHub App has three different numbers: the App id, the installation id and this bot account id.
   * Only the bot account id is right here. Read it from the provider's users endpoint for `<app-slug>[bot]`.
   * A wrong value fails closed: every observation is unresolved. */
  gatewayAuthorId: number;
  baseBranch: string;
  trustedDirectory: string;
  token: string;
  timeoutMs: number;
}

function checkSettings(settings: GitHubAeepObserverSettings): void {
  if (!slug.test(settings.repository) || settings.repository.split('/').some(s => s === '.' || s === '..') ||
      settings.repository.length > 200 || !Number.isSafeInteger(settings.repositoryId) || settings.repositoryId < 1 ||
      !Number.isSafeInteger(settings.gatewayAuthorId) || settings.gatewayAuthorId < 1 ||
      typeof settings.baseBranch !== 'string' || !settings.baseBranch.trim() || settings.baseBranch.length > 255 ||
      !path.isAbsolute(settings.trustedDirectory) || typeof settings.token !== 'string' || !settings.token.trim() ||
      !Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs < 1 || settings.timeoutMs > 30_000)
    throw new Error('Invalid PR observation configuration');
}

/** One pinned read-only provider adapter. Credential issuance and host integrity are embedding responsibilities. */
export function createGitHubAeepPrObserver(settings: GitHubAeepObserverSettings, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): AeepPrObserver {
  checkSettings(settings);
  const scope = Object.freeze({ ...settings });
  const childEnv = Object.freeze({ ...cliEnv({ provider: 'github', token: scope.token }, env),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
  return {
    async observe(repository, headRef, signal): Promise<ObservedPullRequest | undefined | 'unreadable'> {
      if (signal?.aborted || repository !== scope.repository || !ref.test(headRef)) return 'unreadable';
      const branch = headRef.slice('refs/heads/'.length);
      const owner = scope.repository.split('/')[0];
      const endpoint = 'repos/' + scope.repository + '/pulls?state=open&base=' + encodeURIComponent(scope.baseBranch) + '&per_page=' + maxObservations +
        '&head=' + encodeURIComponent(owner + ':' + branch);
      try {
        const response = await runner('gh', ['api', '--hostname', 'github.com', '--method', 'GET', endpoint],
          { cwd: scope.trustedDirectory, timeoutMs: scope.timeoutMs, env: childEnv });
        if (response.exitCode !== 0 || signal?.aborted || response.stdout.length > 1_000_000) return 'unreadable';
        const entries: unknown = JSON.parse(response.stdout);
        // GitHub allows one open pull request per head and base pair, so the query (open, approved base, exact head)
        // normally returns at most one entry. A full page means the list may be cut off and the genuine pull request
        // may be missing from it, so the observer cannot tell and fails closed. It does not page.
        if (!Array.isArray(entries) || entries.length >= maxObservations) return 'unreadable';
        // Filter first by the cheap fields, then validate strictly only the selected candidate. Pull requests by other
        // authors, and any entry that is malformed in a way that excludes it, are ignored and never bind. Exactly one
        // open gateway pull request must remain, and it must pass the strict schema.
        const mine = entries.flatMap(e => {
          const cheap = selector.safeParse(e);
          return cheap.success && cheap.data.user.id === scope.gatewayAuthorId && cheap.data.user.type === 'Bot' ? [e] : [];
        });
        if (mine.length !== 1) return undefined;
        const strict = observation.safeParse(mine[0]);
        // The one gateway pull request could not be read in full, so nothing can be said about it: not "found nothing".
        if (!strict.success) return 'unreadable';
        const pr = strict.data;
        if (pr.base.repo.id !== scope.repositoryId || pr.head.repo.id !== scope.repositoryId ||
            pr.base.repo.full_name !== scope.repository || pr.head.repo.full_name !== scope.repository ||
            pr.base.ref !== scope.baseBranch || pr.head.ref !== branch || pr.base.sha === pr.head.sha) return undefined;
        return { repository: scope.repository, headRepository: scope.repository, headRef,
          baseSha: pr.base.sha, headSha: pr.head.sha, number: pr.number };
      } catch { return 'unreadable'; }
    },
  };
}

/** A settlement read needs the number, whether the pull request is still open, and the repository it targets. */
const settlementEntry = z.object({ number: positive, state: z.enum(['open', 'closed']), base: z.object({ repo: repositorySchema }) });

/**
 * The read-only settlement read (issue #105): every pull request in any state whose head is `<owner>:aeep/<key>`, by
 * any author and onto any base, so a closed one is seen too. One page of at most 10. The repository is read first and its
 * numeric id and full name must equal the pinned ones, and after an empty list it is read again. A mismatch, a full page, a failed request, an entry that does not
 * parse or one onto another repository is `'unreadable'`, never "found nothing", so a hold is settled only on a complete list.
 */
export function createGitHubAeepSettlementObserver(settings: GitHubAeepObserverSettings, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): AeepSettlementObserver {
  checkSettings(settings);
  const scope = Object.freeze({ ...settings });
  const childEnv = Object.freeze({ ...cliEnv({ provider: 'github', token: scope.token }, env),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
  return {
    async listForSettlement(repository, headRef, signal) {
      if (signal?.aborted || repository !== scope.repository || !ref.test(headRef)) return 'unreadable';
      const owner = scope.repository.split('/')[0];
      const endpoint = 'repos/' + scope.repository + '/pulls?state=all&per_page=' + maxObservations +
        '&head=' + encodeURIComponent(owner + ':' + headRef.slice('refs/heads/'.length));
      const read = (path: string) => runner('gh', ['api', '--hostname', 'github.com', '--method', 'GET', path],
        { cwd: scope.trustedDirectory, timeoutMs: scope.timeoutMs, env: childEnv });
      // The positive control. The code host answers an owner that no longer owns the head (a renamed owner, a transferred
      // repository) with 200 and an empty list, so no list is trusted until the repository itself reads back as the pinned one.
      const stillPinned = async (): Promise<boolean> => {
        const pinned = await read('repos/' + scope.repository);
        if (pinned.exitCode !== 0 || signal?.aborted || pinned.stdout.length > 1_000_000) return false;
        const repository = repositorySchema.safeParse(JSON.parse(pinned.stdout));
        return repository.success && repository.data.id === scope.repositoryId && repository.data.full_name === scope.repository;
      };
      try {
        if (!await stillPinned()) return 'unreadable';
        const response = await read(endpoint);
        if (response.exitCode !== 0 || signal?.aborted || response.stdout.length > 1_000_000) return 'unreadable';
        const parsed = z.array(settlementEntry).safeParse(JSON.parse(response.stdout));
        if (!parsed.success || parsed.data.length >= maxObservations) return 'unreadable';
        if (parsed.data.some(p => p.base.repo.id !== scope.repositoryId || p.base.repo.full_name !== scope.repository)) return 'unreadable';
        // A transfer that completed between the two reads gives an empty list after a passed check, so an empty list is
        // trusted only when the repository still reads back as the pinned one after it (issue #128).
        if (parsed.data.length === 0 && !await stillPinned()) return 'unreadable';
        return parsed.data.map(p => ({ number: p.number, open: p.state === 'open' }));
      } catch { return 'unreadable'; }
    },
  };
}
