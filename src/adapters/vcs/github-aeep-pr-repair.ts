import path from 'node:path';
import { z } from 'zod';
import { AEEP_REPAIR_FLAG_MEANINGS, AeepNothingSentError, type AeepRepairCloseRequest, type AeepRepairFlagReason, type AeepRepairPullRequest, type AeepRepairPullRequestSource, type AeepRepairSink } from '../../gateway/aeep-pr-repair';
import type { CommandRunner } from '../../lib/run-command';
import type { BranchPushRecord, RemoteBranch, RemoteBranchPort } from '../../ports/vcs';
import { cliEnv } from '../../vcs/pull-request';

const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const repo = z.object({ id: positive, full_name: z.string() }).nullable();
const side = z.object({ ref: z.string(), sha: z.string(), repo });
const pull = z.object({ number: positive, state: z.string(), draft: z.boolean(), user: z.object({ id: positive, type: z.string(), login: z.string() }), base: side, head: side });
const comment = z.object({ body: z.string().nullable(), user: z.object({ id: positive, type: z.string() }).nullable() });
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const matchingRef = z.object({ ref: z.string(), object: z.object({ sha: z.string() }) });
const branchRecord = z.object({ protected: z.boolean(), commit: z.object({ sha: z.string() }) });
const repoRecord = z.object({ id: positive, default_branch: z.string() });
const activity = z.object({ activity_type: z.string(), after: z.string(), actor: z.object({ id: positive, type: z.string() }).nullable() });
/** The only branch names this adapter reads pushes for or deletes: the gateway's own, `aeep/` and a 64-character key. */
const strayBranchName = /^aeep\/[a-f0-9]{64}$/;
const PAGE = 100;
const MAX_PAGES = 10;

export interface GitHubAeepRepairSettings {
  repository: string;
  /** Numeric id of the repository. A branch is deleted only when the code host reports this id for the configured slug, so a different repository under the old name is refused. A renamed or transferred repository keeps its id, so it is the same repository and is still acted on (recalled, not confirmed). */
  repositoryId: number;
  /** Numeric id of the gateway App's bot account. A flag marker counts only when this account wrote the comment, and the
   * repair credential must act as this account, or each run posts the flag again. */
  gatewayAuthorId: number;
  /** An https link to the flag table in the repair-job page, written into every flag comment. */
  flagGuideUrl: string;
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
 * between that read and the close, the pull request is reopened and the close is reported as skipped. If the reopen
 * fails, the pull request is flagged for a person. The provider has no atomic "close only if unchanged", so this
 * narrows the gap to one request and does not remove it. A reopen can also undo a person's close made in that gap.
 */
export function createGitHubAeepRepair(settings: GitHubAeepRepairSettings, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): { source: AeepRepairPullRequestSource; sink: AeepRepairSink; branches: RemoteBranchPort } {
  if (!slug.test(settings.repository) || settings.repository.split('/').some(s => s === '.' || s === '..') ||
      settings.repository.length > 200 || !path.isAbsolute(settings.trustedDirectory) ||
      typeof settings.token !== 'string' || !settings.token.trim() ||
      !Number.isSafeInteger(settings.repositoryId) || settings.repositoryId < 1 || !Number.isSafeInteger(settings.gatewayAuthorId) || settings.gatewayAuthorId < 1 ||
      typeof settings.flagGuideUrl !== 'string' || !/^https:\/\/\S+$/.test(settings.flagGuideUrl) || settings.flagGuideUrl.length > 500 ||
      !Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs < 1 || settings.timeoutMs > 30_000)
    throw new Error('Invalid PR repair configuration');
  const scope = Object.freeze({ ...settings });
  const childEnv = Object.freeze({ ...cliEnv({ provider: 'github', token: scope.token }, env),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });

  async function api(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', endpoint: string, fields: string[] = []): Promise<unknown> {
    const response = await runner('gh', ['api', '--hostname', 'github.com', '--method', method, endpoint, ...fields],
      { cwd: scope.trustedDirectory, timeoutMs: scope.timeoutMs, env: childEnv });
    if (response.exitCode !== 0 || response.stdout.length > 2_000_000) throw new Error('provider call failed');
    // A delete answers with no body, so there is nothing to read; success is the zero exit.
    return method === 'DELETE' ? undefined : JSON.parse(response.stdout);
  }

  const toView = (p: z.infer<typeof pull>): AeepRepairPullRequest => ({ number: p.number, state: p.state, draft: p.draft, headSha: p.head.sha,
    author: { id: p.user.id, type: p.user.type, login: p.user.login },
    base: { ref: p.base.ref, repositoryId: p.base.repo?.id ?? 0, repository: p.base.repo?.full_name ?? '' },
    head: { ref: p.head.ref, repositoryId: p.head.repo?.id ?? 0, repository: p.head.repo?.full_name ?? '' } });

  // Placeholder fields only: the plan checks `malformed` first, so nothing here is ever closed on.
  const malformedView = (number: number, headRef: string): AeepRepairPullRequest => ({ malformed: true, number, state: 'open', draft: true, headSha: '',
    author: { id: 0, type: '', login: '' }, base: { ref: '', repositoryId: 0, repository: '' }, head: { ref: headRef, repositoryId: 0, repository: '' } });

  const source: AeepRepairPullRequestSource = {
    async listOpenAeepPullRequests() {
      const found: AeepRepairPullRequest[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const list = await api('GET', `repos/${scope.repository}/pulls?state=open&per_page=${PAGE}&page=${page}`);
        if (!Array.isArray(list)) throw new Error('unexpected listing');
        // An entry that is plainly not on an `aeep/` head is skipped. One on an `aeep/` head that does not parse is listed
        // as malformed, so the plan flags that one pull request and the rest of the listing still counts.
        for (const entry of list) {
          const head = (entry as { head?: { ref?: unknown } } | null)?.head?.ref;
          if (typeof head !== 'string' || !head.startsWith('aeep/')) continue;
          const parsed = pull.safeParse(entry);
          if (parsed.success) { found.push(toView(parsed.data)); continue; }
          const number = positive.safeParse((entry as { number?: unknown }).number);
          found.push(malformedView(number.success ? number.data : 0, head));
        }
        if (list.length < PAGE) return found;
      }
      throw new Error('too many open pull requests to list safely');
    },
  };

  const flagEndpoint = (number: number): string => `repos/${scope.repository}/issues/${number}/comments`;

  async function postFlag(number: number, reason: AeepRepairFlagReason): Promise<void> {
    if (!Number.isSafeInteger(number) || number < 1) return;
    const endpoint = flagEndpoint(number);
    const marker = aeepRepairFlagMarker(reason);
    // Only a comment by the gateway account counts: the repository is public, so anyone can type the marker.
    const ours = (c: z.infer<typeof comment>): boolean => c.user?.id === scope.gatewayAuthorId && c.user.type === 'Bot' && (c.body ?? '').includes(marker);
    let seenEnd = false;
    for (let page = 1; page <= MAX_PAGES && !seenEnd; page += 1) {
      const list = await api('GET', `${endpoint}?per_page=${PAGE}&page=${page}`);
      if (!Array.isArray(list)) throw new Error('unexpected comments');
      if (list.some(c => ours(comment.parse(c)))) return;
      seenEnd = list.length < PAGE;
    }
    // Past the page cap the marker may exist further on, so posting again would repeat the notice every run. Fail the item instead.
    if (!seenEnd) throw new Error('too many comments to check for an existing flag');
    await api('POST', endpoint, ['-f', `body=${marker}\nThe AEEP repair job needs a person to look at this pull request (reason: ${reason}).\n\n${AEEP_REPAIR_FLAG_MEANINGS[reason]}\n\nAll the flags and what to do about each: ${scope.flagGuideUrl}`]);
  }

  async function reopen(number: number): Promise<boolean> {
    if (!Number.isSafeInteger(number) || number < 1) return false;
    try {
      const answer = pull.parse(await api('PATCH', `repos/${scope.repository}/pulls/${number}`, ['-f', 'state=open']));
      return answer.state === 'open';
    } catch { return false; }
  }

  const sink: AeepRepairSink = {
    async close(request: AeepRepairCloseRequest) {
      if (!Number.isSafeInteger(request.number) || request.number < 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(request.expectedHeadSha)) return 'skipped-changed';
      const endpoint = `repos/${scope.repository}/pulls/${request.number}`;
      const unchanged = (p: z.infer<typeof pull>): boolean => p.head.sha === request.expectedHeadSha && (!request.requireDraft || p.draft);
      // A failure here is before any change: the job is told nothing was sent, and it tries again at the next run.
      let current: z.infer<typeof pull>;
      try { current = pull.parse(await api('GET', endpoint)); } catch { throw new AeepNothingSentError('the read before the close failed'); }
      if (current.state !== 'open' || !unchanged(current)) return 'skipped-changed';
      // From here the close request is sent. A failure after this point means the answer may be lost, so it is an ordinary throw.
      const closed = pull.parse(await api('PATCH', endpoint, ['-f', 'state=closed']));
      if (closed.state !== 'closed') return 'skipped-changed';
      if (unchanged(closed)) return 'closed';
      // It changed between the read and the close: give it back and let the next run decide. A pull request that stays
      // closed is never listed again, so a failed reopen is flagged for a person.
      if (!await reopen(request.number)) await postFlag(request.number, 'reopen-failed');
      return 'skipped-changed';
    },
    reopen,
    flag: postFlag,
  };
  const owner = scope.repository.split('/')[0] as string;

  const branches: RemoteBranchPort = {
    async listBranches(prefix: string): Promise<readonly RemoteBranch[]> {
      if (typeof prefix !== 'string' || !/^aeep\/[a-f0-9]{0,64}$/.test(prefix)) throw new Error('only aeep/ branches are listed');
      const found: RemoteBranch[] = [];
      for (let page = 1; page <= MAX_PAGES; page += 1) {
        const list = await api('GET', `repos/${scope.repository}/git/matching-refs/heads/${prefix}?per_page=${PAGE}&page=${page}`);
        if (!Array.isArray(list)) throw new Error('unexpected listing');
        for (const entry of list) {
          const parsed = matchingRef.safeParse(entry);
          // An entry that cannot be read is listed with an empty head, so the plan flags it and never deletes it.
          const ref = parsed.success ? parsed.data.ref : (entry as { ref?: unknown } | null)?.ref;
          if (typeof ref !== 'string' || !ref.startsWith('refs/heads/')) continue;
          found.push({ name: ref.slice('refs/heads/'.length), headSha: parsed.success ? parsed.data.object.sha : '' });
        }
        if (list.length < PAGE) return found;
      }
      throw new Error('too many branches to list safely');
    },

    async readBranchPushes(name: string): Promise<BranchPushRecord> {
      if (!strayBranchName.test(name)) throw new Error('only aeep/ branches are read');
      const list = await api('GET', `repos/${scope.repository}/activity?ref=refs/heads/${name}&per_page=${PAGE}&direction=desc`);
      if (!Array.isArray(list)) throw new Error('unexpected activity');
      const events = list.map(e => activity.safeParse(e));
      // A full page may be cut short, and an event that cannot be read or has no actor cannot be attributed: not complete.
      const complete = list.length < PAGE && list.length > 0 && events.every(e => e.success && e.data.actor !== null);
      const readable = events.flatMap(e => (e.success ? [e.data] : []));
      return { complete, latestSha: readable[0]?.after ?? '',
        actors: readable.flatMap(e => (e.actor === null ? [] : [{ id: e.actor.id, type: e.actor.type }])) };
    },

    async deleteBranch(request: { name: string; expectedHeadSha: string }): Promise<'deleted' | 'skipped-changed'> {
      if (!strayBranchName.test(request.name) || !sha.safeParse(request.expectedHeadSha).success) return 'skipped-changed';
      // The repository must be the one this adapter was configured for, by id, and the branch is never its default branch.
      const repository = repoRecord.parse(await api('GET', `repos/${scope.repository}`));
      if (repository.id !== scope.repositoryId || repository.default_branch === request.name) return 'skipped-changed';
      const branch = branchRecord.parse(await api('GET', `repos/${scope.repository}/branches/${request.name}`));
      if (branch.protected || branch.commit.sha !== request.expectedHeadSha) return 'skipped-changed';
      // A pull request opened since the plan was made keeps its branch, whether the branch is its head or its base (a stacked
      // pull request: GitHub may close or retarget it when its base branch goes; recalled, not confirmed). Only open ones count, so `state=open` is pinned.
      const asHead = await api('GET', `repos/${scope.repository}/pulls?state=open&head=${owner}:${request.name}&per_page=1`);
      if (!Array.isArray(asHead) || asHead.length > 0) return 'skipped-changed';
      const asBase = await api('GET', `repos/${scope.repository}/pulls?state=open&base=${request.name}&per_page=1`);
      if (!Array.isArray(asBase) || asBase.length > 0) return 'skipped-changed';
      // GitHub has no "delete only if unchanged", so a push or a new pull request in this last gap is not caught.
      await api('DELETE', `repos/${scope.repository}/git/refs/heads/${request.name}`);
      return 'deleted';
    },
  };
  return { source, sink, branches };
}
