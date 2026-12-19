import assert from 'node:assert/strict';
import { it } from 'vitest';
import { GithubAeepPrObserver } from './aeep-github-pr-observer';
import type { FetchLike } from '../lib/http';

const repository = 'example/widgets';
const branch = 'aeep/' + 'a'.repeat(64);
const headRef = 'refs/heads/' + branch;
const pr = { number: 12, state: 'open', head: { repo: { full_name: repository }, ref: branch, sha: 'b'.repeat(40) },
  base: { repo: { full_name: repository }, sha: 'c'.repeat(40) } };
const create = (fetchImpl: FetchLike, timeoutMs = 5000) => new GithubAeepPrObserver({
  repository, headRef, token: 'fixture-only', fetchImpl, timeoutMs });
const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);

it('reads the exact scoped PR via an authenticated fixed origin GET only', async () => {
  let calls = 0;
  const observer = create(async (url, init) => {
    calls++;
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.github.com');
    assert.equal(parsed.pathname, '/repos/example/widgets/pulls');
    assert.equal(parsed.searchParams.get('head'), 'example:' + branch);
    assert.equal(parsed.searchParams.get('state'), 'all');
    assert.equal(parsed.searchParams.get('per_page'), '2');
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer fixture-only');
    return json([pr]);
  });
  assert.equal(await observer.observe('other/widgets', headRef), undefined);
  assert.equal(await observer.observe(repository, 'refs/heads/aeep/' + 'd'.repeat(64)), undefined);
  assert.equal(calls, 0);
  assert.deepEqual(await observer.observe(repository, headRef), { repository, headRepository: repository, headRef,
    headSha: pr.head.sha, baseSha: pr.base.sha, number: 12 });
  assert.equal(calls, 1);
});

it('rejects ambiguity, incomplete pages, foreign repository, incorrect ref and malformed data', async () => {
  const cases = [json([]), json([pr, pr]), json([pr], { headers: { Link: '<https://example.invalid>; rel="next"' } }),
    json([{ ...pr, head: { ...pr.head, repo: { full_name: 'example/fork' } } }]),
    json([{ ...pr, base: { ...pr.base, repo: null } }]),
    json([{ ...pr, head: { ...pr.head, ref: 'wrong' } }]),
    json([{ ...pr, number: 0 }]), json([{ ...pr, base: { ...pr.base, sha: 'bad' } }]),
    new Response('invalid'), json([pr], { status: 403 }), json([pr], { status: 302 }),
    new Response('x'.repeat(1024 * 1024 + 1))];
  for (const response of cases) assert.equal(await create(async () => response).observe(repository, headRef), undefined);
});

it('fails closed on cancellation, late response, transport errors and invalid scope', async () => {
  let calls = 0;
  const controller = new AbortController();
  const observer = create(async () => { calls++; controller.abort(); return json([pr]); });
  assert.equal(await observer.observe(repository, headRef, AbortSignal.abort()), undefined);
  assert.equal(calls, 0);
  assert.equal(await observer.observe(repository, headRef, controller.signal), undefined);
  assert.equal(calls, 1);
  assert.equal(await create(async () => { await new Promise(resolve => setTimeout(resolve, 20)); return json([pr]); }, 1)
    .observe(repository, headRef), undefined);
  assert.equal(await create(async () => { throw new Error('untrusted'); }).observe(repository, headRef), undefined);
  assert.throws(() => new GithubAeepPrObserver({ repository: '../widgets', headRef, token: 'fixture-only' }));
  assert.throws(() => new GithubAeepPrObserver({ repository, headRef, token: 'fixture only' }));
});
