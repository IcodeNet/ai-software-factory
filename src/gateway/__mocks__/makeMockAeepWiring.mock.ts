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

/** A fake code host behind the command runner. It records every request and keeps one pull request in memory. */
export function makeFakeHost(opts: { baseSha?: string; failOn?: 'ref' | 'pull'; loseAckOn?: 'pull' } = {}) {
  const calls: Array<{ method: string; endpoint: string; fields: string[] }> = [];
  const comments: Array<{ body: string; user: { id: number; type: string } }> = [];
  const state = { refs: new Map<string, string>(), pull: undefined as undefined | Record<string, unknown>, baseSha: opts.baseSha ?? BASE_SHA };
  const side = (ref: string, sha: string) => ({ ref, sha, repo: { id: 123, full_name: REPO } });
  const runner = vi.fn<CommandRunner>(async (_cmd, args) => {
    const at = args.indexOf('--method');
    const method = args[at + 1] ?? '';
    const endpoint = args[at + 2] ?? '';
    const fields = args.slice(at + 3);
    calls.push({ method, endpoint, fields });
    const field = (name: string) => fields.find(f => f.startsWith(name + '='))?.slice(name.length + 1) ?? '';
    if (method === 'GET' && endpoint.includes('/git/ref/heads/')) return ok({ ref: 'refs/heads/main', object: { sha: state.baseSha } });
    if (method === 'POST' && endpoint.endsWith('/git/refs')) {
      if (opts.failOn === 'ref' || state.refs.has(field('ref'))) return fail;
      state.refs.set(field('ref'), field('sha'));
      return ok({ ref: field('ref'), object: { sha: field('sha') } });
    }
    if (method === 'POST' && endpoint.endsWith('/pulls')) {
      if (opts.failOn === 'pull') return fail;
      const head = field('head');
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
  return { runner, calls, state, comments };
}
