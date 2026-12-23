import { createHash } from 'node:crypto';
import { vi } from 'vitest';
import { parseAeepDispatch } from '../aeep-receipt';
import type { CommandRunner } from '../../lib/run-command';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export const REPO = 'example/widgets';
export const BASE_SHA = 'a'.repeat(40);
export const HEAD_SHA = 'b'.repeat(40);
export const BOT_ID = 9001;

export function makeDispatch(taskId = 'wire-task', fence = 1) {
  const order = { schemaVersion: 1, taskId, repository: REPO, baseSha: BASE_SHA, workflow: 'ticket-to-pr',
    item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
  return parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', taskId, fence])), payloadSha256: sha(JSON.stringify(order)),
    order, lease: { taskId, workerId: 'worker-1', fence } });
}

export const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
const fail = { exitCode: 1, stdout: '', stderr: 'error' };
/** What the code host is assumed to answer to a second open pull request for the same head and base (ADR 0143). */
const refusedDuplicate = { exitCode: 1, stdout: JSON.stringify({ message: 'Validation Failed' }), stderr: 'gh: Validation Failed (HTTP 422)' };

/**
 * A fake code host behind the command runner. It records every request and keeps one pull request in memory. It refuses
 * a branch that exists and a second open pull request for the same head and base, can drop the reply to the pull request
 * call (`loseAckOn`), and can hold that call until the test releases it (`slowOn`); a held call acts only on release.
 */
export function makeFakeHost(opts: { baseSha?: string; failOn?: 'ref' | 'pull'; loseAckOn?: 'pull'; slowOn?: 'pull' } = {}) {
  const calls: Array<{ method: string; endpoint: string; fields: string[] }> = [];
  const comments: Array<{ body: string; user: { id: number; type: string } }> = [];
  const state = { refs: new Map<string, string>(), pull: undefined as undefined | Record<string, unknown>, baseSha: opts.baseSha ?? BASE_SHA,
    // For the branch calls: who pushed each ref (by full ref name; the gateway bot unless set), protected branches and the default branch.
    pushers: new Map<string, Array<{ id: number; type: string } | null>>(), protectedBranches: new Set<string>(), defaultBranch: 'main', repositoryId: 123,
    pullsOpened: 0 };
  let release: () => void = () => {};
  let arrived: () => void = () => {};
  const held = new Promise<void>((resolve) => { arrived = resolve; });
  const side = (ref: string, sha: string) => ({ ref, sha, repo: { id: 123, full_name: REPO } });
  const runner = vi.fn<CommandRunner>(async (_cmd, args) => {
    const at = args.indexOf('--method');
    const method = args[at + 1] ?? '';
    const endpoint = args[at + 2] ?? '';
    const fields = args.slice(at + 3);
    calls.push({ method, endpoint, fields });
    const field = (name: string) => fields.find(f => f.startsWith(name + '='))?.slice(name.length + 1) ?? '';
    const branchPrefix = `repos/${REPO}/git/matching-refs/heads/`;
    if (method === 'GET' && endpoint === `repos/${REPO}`) return ok({ id: state.repositoryId, full_name: REPO, default_branch: state.defaultBranch });
    if (method === 'GET' && endpoint.startsWith(branchPrefix)) {
      const prefix = 'refs/heads/' + (endpoint.slice(branchPrefix.length).split('?')[0] ?? '');
      return ok([...state.refs].filter(([ref]) => ref.startsWith(prefix)).map(([ref, sha]) => ({ ref, object: { sha, type: 'commit' } })));
    }
    if (method === 'GET' && endpoint.startsWith(`repos/${REPO}/branches/`)) {
      const name = endpoint.slice(`repos/${REPO}/branches/`.length);
      const sha = state.refs.get('refs/heads/' + name);
      return sha === undefined ? fail : ok({ name, protected: state.protectedBranches.has(name), commit: { sha } });
    }
    if (method === 'GET' && endpoint.startsWith(`repos/${REPO}/activity?ref=`)) {
      const ref = endpoint.slice(`repos/${REPO}/activity?ref=`.length).split('&')[0] ?? '';
      const sha = state.refs.get(ref) ?? '';
      return ok((state.pushers.get(ref) ?? [{ id: BOT_ID, type: 'Bot' }]).map(actor => ({ activity_type: 'branch_creation', after: sha, actor })));
    }
    if (method === 'DELETE' && endpoint.startsWith(`repos/${REPO}/git/refs/heads/`)) {
      const ref = 'refs/heads/' + endpoint.slice(`repos/${REPO}/git/refs/heads/`.length);
      return state.refs.delete(ref) ? { exitCode: 0, stdout: '', stderr: '' } : fail;
    }
    if (method === 'GET' && endpoint.includes('/pulls?') && (endpoint.includes('&head=') || endpoint.includes('&base='))) {
      // Respects `state` (as the code host does), and filters on `head=<owner>:<ref>` or `base=<ref>`.
      const query = new URLSearchParams(endpoint.split('?')[1] ?? '');
      const wanted = query.get('state') ?? 'open';
      const head = query.get('head')?.split(':').slice(1).join(':');
      const base = query.get('base');
      const pull = state.pull;
      const matches = pull !== undefined && (wanted === 'all' || pull.state === wanted) &&
        (head === undefined || (pull.head as { ref: string }).ref === head) && (base === null || (pull.base as { ref: string } | undefined)?.ref === base);
      return ok(matches ? [pull] : []);
    }
    if (method === 'GET' && endpoint.includes('/git/ref/heads/')) return ok({ ref: 'refs/heads/main', object: { sha: state.baseSha } });
    if (method === 'POST' && endpoint.endsWith('/git/refs')) {
      if (opts.failOn === 'ref' || state.refs.has(field('ref'))) return fail;
      state.refs.set(field('ref'), field('sha'));
      return ok({ ref: field('ref'), object: { sha: field('sha') } });
    }
    if (method === 'POST' && endpoint.endsWith('/pulls')) {
      if (opts.failOn === 'pull') return fail;
      if (opts.slowOn === 'pull') { arrived(); await new Promise<void>((resolve) => { release = resolve; }); }
      const head = field('head');
      const open = state.pull as undefined | { state: string; head: { ref: string }; base: { ref: string } };
      if (open?.state === 'open' && open.head.ref === head && open.base.ref === field('base')) return refusedDuplicate;
      state.pullsOpened += 1;
      state.pull = { number: 12, state: 'open', user: { id: BOT_ID, type: 'Bot', login: 'gateway[bot]' }, draft: fields.includes('draft=true'), body: field('body'),
        base: side(field('base'), state.baseSha), head: side(head, state.refs.get('refs/heads/' + head) ?? '') };
      // A lost acknowledgement: the host acted, the caller never hears.
      return opts.loseAckOn === 'pull' ? fail : ok(state.pull);
    }
    if (state.pull !== undefined && endpoint.endsWith('/pulls/' + String(state.pull.number))) {
      if (method === 'PATCH') state.pull.state = fields[1] === 'state=closed' ? 'closed' : 'open';
      return ok(structuredClone(state.pull));
    }
    if (method === 'GET' && endpoint.includes('/comments')) return ok(comments);
    if (method === 'POST' && endpoint.includes('/comments')) { comments.push({ body: field('body'), user: { id: BOT_ID, type: 'Bot' } }); return ok({}); }
    if (method === 'GET' && endpoint.includes('/pulls?')) return ok(state.pull === undefined || state.pull.state !== 'open' ? [] : [state.pull]);
    return fail;
  });
  return { runner, calls, state, comments, held, release: () => release() };
}
