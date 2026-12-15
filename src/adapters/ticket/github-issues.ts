/**
 * GitHub Issues ticket adapter, built only from GitHub's published REST docs (read 2026-10-22):
 * - Create/update an issue: https://docs.github.com/en/rest/issues/issues#create-an-issue and #update-an-issue
 * - Create a comment: https://docs.github.com/en/rest/issues/comments#create-an-issue-comment
 * - Auth and version headers: https://docs.github.com/en/rest/authentication/authenticating-to-the-rest-api and
 *   https://docs.github.com/en/rest/about-the-rest-api/api-versions (no header means 2022-11-28, which we pin)
 * Sent fields: `title`, `body`, `labels`, `assignees`, `type`, `state`, `state_reason`. Read back: `number`, `html_url`, `id`.
 * `priority` and `parentRef` have no plain field in that API, so they go into the body text instead of being invented.
 */
import { z } from 'zod';
import { redactText } from '../../events/redact';
import { describeCallFailure, HttpError, type FetchLike } from '../../lib/http';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef, TicketUpdate } from '../../ports/ticket';
import { TicketUnavailableError } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';

export const GITHUB_ISSUES_TICKET_ID = 'github-issues';

export const GITHUB_API_URL = 'https://api.github.com';
export const GITHUB_API_VERSION = '2022-11-28';

const REPO_PATTERN = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const REF_PATTERN = /^([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})#(\d{1,10})$/;

/** Neutral state names mapped onto the two states the API has. */
const STATE_MAP: Record<string, { state: 'open' | 'closed'; state_reason?: string }> = {
  open: { state: 'open', state_reason: 'reopened' },
  reopened: { state: 'open', state_reason: 'reopened' },
  done: { state: 'closed', state_reason: 'completed' },
  closed: { state: 'closed', state_reason: 'completed' },
  'wont-do': { state: 'closed', state_reason: 'not_planned' },
};

const issueResponseSchema = z.looseObject({ number: z.number().int(), html_url: z.url() });
const commentResponseSchema = z.looseObject({ id: z.number().int() });

export interface GithubIssuesTicketOptions {
  token: string;
  baseUrl?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

function issueBody(draft: Pick<TicketDraft, 'body' | 'priority' | 'parentRef' | 'correlationId'>): string {
  const meta = [draft.priority ? `Priority: ${draft.priority}` : '', draft.parentRef ? `Parent: ${draft.parentRef}` : '', `Correlation: ${draft.correlationId}`].filter((line) => line.length > 0);
  return `${redactText(draft.body)}\n\n---\n${meta.join('\n')}`;
}

const ISSUE_PAGE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100})\/issues\/(\d{1,10})$/;

/** The issue an event from the github-issues source came from, read from its origin link (kept after a restart, unlike the raw payload). */
export function githubIssueRefOf(event: Pick<WorkEvent, 'source' | 'links'>): string | undefined {
  if (event.source !== GITHUB_ISSUES_TICKET_ID) return undefined;
  const origin = event.links.find((link) => link.rel === 'origin');
  const match = origin === undefined ? null : ISSUE_PAGE.exec(origin.url);
  if (!match?.[1] || !match[2] || match[1].split('/').some((part) => part === '.' || part === '..')) return undefined;
  return `${match[1]}#${match[2]}`;
}

function splitRef(ref: string): { repo: string; number: string } {
  const match = REF_PATTERN.exec(ref);
  if (!match?.[1] || !match[2]) throw new TicketUnavailableError(GITHUB_ISSUES_TICKET_ID, 'ref must look like owner/repo#123');
  return { repo: match[1], number: match[2] };
}

export class GithubIssuesTicketAdapter implements TicketPort {
  readonly id = GITHUB_ISSUES_TICKET_ID;
  private readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;

  constructor(private readonly options: GithubIssuesTicketOptions) {
    this.baseUrl = (options.baseUrl ?? GITHUB_API_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  async create(draft: TicketDraft, options?: { dryRun?: boolean }): Promise<DryRunDraft | TicketRef> {
    if (!REPO_PATTERN.test(draft.project)) throw new TicketUnavailableError(this.id, 'project must look like owner/repo');
    const payload = { title: redactText(draft.title), body: issueBody(draft), labels: draft.labels, ...(draft.assignee ? { assignees: [draft.assignee] } : {}), type: draft.type };
    const url = `${this.baseUrl}/repos/${draft.project}/issues`;
    if (options?.dryRun) return { mode: 'dry-run', draft: { ...draft, title: payload.title, body: payload.body }, wouldSend: { method: 'POST', url, body: payload }, warnings: [] };
    const issue = issueResponseSchema.parse(await this.request('POST', url, payload));
    return { ref: `${draft.project}#${issue.number}`, url: issue.html_url };
  }

  async update(ref: string, change: TicketUpdate): Promise<TicketRef> {
    const { repo, number } = splitRef(ref);
    const payload = {
      ...(change.title === undefined ? {} : { title: redactText(change.title) }),
      ...(change.body === undefined ? {} : { body: redactText(change.body) }),
      ...(change.labels === undefined ? {} : { labels: change.labels }),
      ...(change.assignee === undefined ? {} : { assignees: [change.assignee] }),
    };
    const issue = issueResponseSchema.parse(await this.request('PATCH', `${this.baseUrl}/repos/${repo}/issues/${number}`, payload));
    return { ref, url: issue.html_url };
  }

  async comment(ref: string, body: string): Promise<{ commentId: string }> {
    const { repo, number } = splitRef(ref);
    const comment = commentResponseSchema.parse(await this.request('POST', `${this.baseUrl}/repos/${repo}/issues/${number}/comments`, { body: redactText(body) }));
    return { commentId: String(comment.id) };
  }

  async transition(ref: string, toState: string, reason?: string): Promise<TicketRef> {
    const target = STATE_MAP[toState];
    if (!target) throw new TicketUnavailableError(this.id, `unknown state ${toState.slice(0, 40)}; use one of ${Object.keys(STATE_MAP).join(', ')}`);
    const { repo, number } = splitRef(ref);
    if (reason !== undefined) await this.comment(ref, reason);
    const issue = issueResponseSchema.parse(await this.request('PATCH', `${this.baseUrl}/repos/${repo}/issues/${number}`, target));
    return { ref, url: issue.html_url };
  }

  /** Errors carry status and URL only, never the token or the response body. */
  private async request(method: 'POST' | 'PATCH', url: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: { Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', Authorization: `Bearer ${this.options.token}`, 'X-GitHub-Api-Version': GITHUB_API_VERSION },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new TicketUnavailableError(this.id, describeCallFailure(error));
    }
    if (!response.ok) throw new TicketUnavailableError(this.id, new HttpError(response.status, url).message, response.status);
    try {
      return await response.json();
    } catch (error) {
      throw new TicketUnavailableError(this.id, describeCallFailure(error));
    }
  }
}
