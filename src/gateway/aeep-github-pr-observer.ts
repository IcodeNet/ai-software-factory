import type { FetchLike } from '../lib/http';
import type { AeepPrObserver, ObservedPullRequest } from './aeep-pr-binding';

const repositoryPattern = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const branchPattern = /^refs\/heads\/aeep\/[a-f0-9]{64}$/;
const shaPattern = /^[a-f0-9]{40}$/;
const maxBodyBytes = 1024 * 1024;

export interface GithubPrObservationOptions {
  repository: string;
  headRef: string;
  /** Host-provided, repository-scoped read-only credential; never a job or HTTP body field. */
  token: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function parseObservation(value: unknown, repository: string, branch: string): ObservedPullRequest | undefined {
  if (!Array.isArray(value) || value.length !== 1) return undefined;
  const pr = record(value[0]);
  const head = record(pr?.head);
  const base = record(pr?.base);
  if (!pr || !head || !base || record(head.repo)?.full_name !== repository ||
      record(base.repo)?.full_name !== repository || head.ref !== branch ||
      (pr.state !== 'open' && pr.state !== 'closed') ||
      typeof pr.number !== 'number' || !Number.isSafeInteger(pr.number) || pr.number < 1 ||
      typeof head.sha !== 'string' || !shaPattern.test(head.sha) ||
      typeof base.sha !== 'string' || !shaPattern.test(base.sha)) return undefined;
  return { repository, headRepository: repository, headRef: 'refs/heads/' + branch,
    baseSha: base.sha, headSha: head.sha, number: pr.number };
}

async function boundedBody(response: Response, signal: AbortSignal): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let content = '';
  try {
    while (!signal.aborted) {
      const chunk = await reader.read();
      if (signal.aborted) return undefined;
      if (chunk.done) return JSON.parse(content + decoder.decode()) as unknown;
      size += chunk.value.byteLength;
      if (size > maxBodyBytes) return undefined;
      content += decoder.decode(chunk.value, { stream: true });
    }
    return undefined;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Fixed-origin, scoped read-only observer. No mutation, retry or token minting.
 * A complete unique result is point-in-time evidence, never effect authority. */
export class GithubAeepPrObserver implements AeepPrObserver {
  readonly #repository: string;
  readonly #headRef: string;
  readonly #token: string;
  readonly #timeoutMs: number;
  readonly #fetch: FetchLike;

  constructor(options: GithubPrObservationOptions) {
    const timeoutMs = options.timeoutMs ?? 5000;
    if (!repositoryPattern.test(options.repository) ||
        options.repository.split('/').some(part => part === '.' || part === '..') ||
        !branchPattern.test(options.headRef) || typeof options.token !== 'string' ||
        !/^[!-~]{1,4096}$/.test(options.token) ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000)
      throw new Error('Invalid scoped PR observer configuration');
    this.#repository = options.repository;
    this.#headRef = options.headRef;
    this.#token = options.token;
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  async observe(repository: string, headRef: string, signal?: AbortSignal): Promise<ObservedPullRequest | undefined> {
    if (repository !== this.#repository || headRef !== this.#headRef || signal?.aborted) return undefined;
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const branch = headRef.slice('refs/heads/'.length);
    const url = new URL('https://api.github.com/repos/' + repository + '/pulls');
    url.search = new URLSearchParams({ state: 'all', head: repository.split('/')[0] + ':' + branch, per_page: '2' }).toString();
    try {
      const response = await this.#fetch(url.toString(), { method: 'GET', redirect: 'error', cache: 'no-store',
        headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + this.#token,
          'X-GitHub-Api-Version': '2022-11-28' }, signal: deadline });
      if (deadline.aborted || response.status !== 200 || response.redirected || response.headers.has('link')) {
        void response.body?.cancel().catch(() => undefined);
        return undefined;
      }
      const result = await boundedBody(response, deadline);
      return deadline.aborted ? undefined : parseObservation(result, repository, branch);
    } catch { return undefined; }
  }
}
