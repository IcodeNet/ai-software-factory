import path from 'node:path';
import { z } from 'zod';
import type { AeepRepairCloseRequest, AeepRepairFlagReason, AeepRepairPullRequest, AeepRepairPullRequestSource, AeepRepairSink } from '../../gateway/aeep-pr-repair';
import type { CommandRunner } from '../../lib/run-command';
import { cliEnv } from '../../vcs/pull-request';

const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repo = z.object({ id: positive, full_name: z.string() }).nullable();
const side = z.object({ ref: z.string(), sha: z.string(), repo });
const pull = z.object({ number: positive, state: z.string(), draft: z.boolean(), user: z.object({ id: positive, type: z.string(), login: z.string() }), base: side, head: side });
const comment = z.object({ body: z.string().nullable() });
const PAGE = 100;
const MAX_PAGES = 10;

export interface GitHubAeepRepairSettings {
  repository: string;
  trustedDirectory: string;
  token: string;
  timeoutMs: number;
}

/** The text a flag comment starts with. A flag is idempotent per pull request and reason by looking for it first. */
export function aeepRepairFlagMarker(reason: AeepRepairFlagReason): string { return `<!-- aeep-repair-flag reason=${reason} -->`; }

/**
 * The code-host side of the repair job: list the open pull requests on `aeep/` heads, close a stray draft, flag one
 * for a person. Closing is a compare-and-set in two guards. The close re-reads the pull request and refuses if the
 * head commit or draft state changed. After the close, the answer is checked again; if the head moved in the gap
 * between that read and the close, the pull request is reopened and the close is reported as skipped. The provider
 * has no atomic "close only if unchanged", so this narrows the gap to one request and does not remove it.
 */
export function createGitHubAeepRepair(settings: GitHubAeepRepairSettings, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): { source: AeepRepairPullRequestSource; sink: AeepRepairSink } {
  if (!slug.test(settings.repository) || settings.repository.split('/').some(s => s === '.' || s === '..') ||
      settings.repository.length > 200 || !path.isAbsolute(settings.trustedDirectory) ||
      typeof settings.token !== 'string' || !settings.token.trim() ||
      !Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs < 1 || settings.timeoutMs > 30_000)
    throw new Error('Invalid PR repair configuration');
  const scope = Object.freeze({ ...settings });
  const childEnv = Object.freeze({ ...cliEnv({ provider: 'github', token: scope.token }, env),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });

  async function api(method: 'GET' | 'POST' | 'PATCH', endpoint: string, fields: string[] = []): Promise<unknown> {
    const response = await runner('gh', ['api', '--hostname', 'github.com', '--method', method, endpoint, ...fields],
      { cwd: scope.trustedDirectory, timeoutMs: scope.timeoutMs, env: childEnv });
    if (response.exitCode !== 0 || response.stdout.length > 2_000_000) throw new Error('provider call failed');
    return JSON.parse(response.stdout);
  }

  const toView = (p: z.infer<typeof pull>): AeepRepairPullRequest => ({ number: p.number, state: p.state, draft: p.draft, headSha: p.head.sha,
    author: { id: p.user.id, type: p.user.type, login: p.user.login },
    base: { ref: p.base.ref, repositoryId: p.base.repo?.id ?? 0, repository: p.base.repo?.full_name ?? '' },
    head: { ref: p.head.ref, repositoryId: p.head.repo?.id ?? 0, repository: p.head.repo?.full_name ?? '' } });

  const source: AeepRepairPullRequestSource = {
    async listOpenAeepPullRequests() {
      const found: AeepRepairPullRequest[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const list = await api('GET', `repos/${scope.repository}/pulls?state=open&per_page=${PAGE}&page=${page}`);
        if (!Array.isArray(list)) throw new Error('unexpected listing');
        // An entry that does not parse is skipped here only if it is plainly not ours; a listing that cannot be read at all fails the run.
        for (const entry of list) {
          const head = (entry as { head?: { ref?: unknown } } | null)?.head?.ref;
          if (typeof head === 'string' && head.startsWith('aeep/')) found.push(toView(pull.parse(entry)));
        }
        if (list.length < PAGE) return found;
      }
      throw new Error('too many open pull requests to list safely');
    },
  };

  const sink: AeepRepairSink = {
    async close(request: AeepRepairCloseRequest) {
      if (!Number.isSafeInteger(request.number) || request.number < 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.expectedHeadSha)) return 'skipped-changed';
      const endpoint = `repos/${scope.repository}/pulls/${request.number}`;
      const unchanged = (p: z.infer<typeof pull>): boolean => p.head.sha === request.expectedHeadSha && (!request.requireDraft || p.draft);
      const current = pull.parse(await api('GET', endpoint));
      if (current.state !== 'open' || !unchanged(current)) return 'skipped-changed';
      const closed = pull.parse(await api('PATCH', endpoint, ['-f', 'state=closed']));
      if (unchanged(closed)) return 'closed';
      // It changed between the read and the close: give it back and let the next run decide.
      await api('PATCH', endpoint, ['-f', 'state=open']);
      return 'skipped-changed';
    },
    async flag(number, reason) {
      if (!Number.isSafeInteger(number) || number < 1) return;
      const endpoint = `repos/${scope.repository}/issues/${number}/comments`;
      const marker = aeepRepairFlagMarker(reason);
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const list = await api('GET', `${endpoint}?per_page=${PAGE}&page=${page}`);
        if (!Array.isArray(list)) throw new Error('unexpected comments');
        if (list.some(c => (comment.parse(c).body ?? '').includes(marker))) return;
        if (list.length < PAGE) break;
      }
      await api('POST', endpoint, ['-f', `body=${marker}\nThe AEEP repair job needs a person to look at this pull request: ${reason}.`]);
    },
  };
  return { source, sink };
}
