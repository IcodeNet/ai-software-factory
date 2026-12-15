/**
 * Jira ticket adapter, comments only, built from Atlassian's published docs (read 2026-12-15):
 * - Add comment (v2 takes a plain-text `body`; Cloud and Data Center): https://developer.atlassian.com/cloud/jira/platform/rest/v2/api-group-issue-comments/#api-rest-api-2-issue-issueidorkey-comment-post
 * - Basic auth with an account email and API token (Cloud): https://developer.atlassian.com/cloud/jira/platform/basic-auth-for-rest-apis/
 * - Bearer personal access token (Data Center): https://confluence.atlassian.com/enterprise/using-personal-access-tokens-1026032365.html
 * - Webhook `issue.self` is the issue's REST address: https://developer.atlassian.com/cloud/jira/platform/webhooks/#example-callback-for-an-issue-related-event
 * Sent: `body`. Read back: `id`. Creating, editing and moving issues are not built yet, so those calls refuse; a dry-run create returns a preview with a warning.
 */
import { z } from 'zod';
import { redactText } from '../../events/redact';
import type { FetchLike } from '../../lib/http';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef } from '../../ports/ticket';
import { TicketUnavailableError } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';
import { commentOnlyDryRun, linkTail, trackerRequest, unsupported } from './tracker-http';

export const JIRA_TICKET_ID = 'jira';

const KEY = /^[A-Z][A-Z0-9_]{0,49}-\d{1,10}$/;
const SELF = /^(https:\/\/[^\s?#]+?)\/rest\/api\/(?:2|3|latest)\/issue\/[A-Za-z0-9-]{1,64}$/;
const commentResponseSchema = z.looseObject({ id: z.union([z.string(), z.number()]) });

/** The issue's web page built from the payload's `issue.self`, or nothing when that address does not have the documented shape. */
export function jiraOriginOf(self: unknown, key: string): string | undefined {
  const match = typeof self === 'string' && KEY.test(key) ? SELF.exec(self) : null;
  if (!match?.[1] || /\/\.\.?(\/|$)/.test(match[1])) return undefined;
  return `${match[1]}/browse/${key}`;
}

/** The issue key, only when the origin link is a browse page on the configured site; the host is never taken from the ticket. */
export function jiraRefOf(origin: string | undefined, siteUrl: string | undefined): string | undefined {
  const tail = linkTail(origin, siteUrl);
  const match = tail === undefined ? null : /^browse\/([A-Z][A-Z0-9_]{0,49}-\d{1,10})$/.exec(tail);
  return match?.[1];
}

/** The issue an event from the jira source came from: its origin link must be on the configured site and name the event's own key. */
export function jiraEventRefOf(event: Pick<WorkEvent, 'id' | 'source' | 'links'>, siteUrl: string | undefined): string | undefined {
  if (event.source !== JIRA_TICKET_ID) return undefined;
  const key = jiraRefOf(event.links.find((link) => link.rel === 'origin')?.url, siteUrl);
  return key !== undefined && event.id === `${JIRA_TICKET_ID}:${key}` ? key : undefined;
}

export interface JiraTicketOptions {
  siteUrl: string;
  token: string;
  /** Set for basic auth (Cloud: the account email); unset sends the token as a bearer token. */
  user?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export class JiraTicketAdapter implements TicketPort {
  readonly id = JIRA_TICKET_ID;

  constructor(private readonly options: JiraTicketOptions) {}

  create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  async create(draft: TicketDraft, options?: { dryRun?: boolean }): Promise<DryRunDraft | TicketRef> {
    if (options?.dryRun) return commentOnlyDryRun(this.id, draft);
    throw unsupported(this.id);
  }

  async update(): Promise<TicketRef> {
    throw unsupported(this.id);
  }

  async transition(): Promise<TicketRef> {
    throw unsupported(this.id);
  }

  async comment(ref: string, body: string): Promise<{ commentId: string }> {
    if (!KEY.test(ref)) throw new TicketUnavailableError(this.id, 'ref must be an issue key such as SHOP-12');
    const { siteUrl, token, user } = this.options;
    const authorization = user === undefined ? `Bearer ${token}` : `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
    const reply = await trackerRequest(this.id, {
      method: 'POST',
      url: `${siteUrl.replace(/\/+$/, '')}/rest/api/2/issue/${ref}/comment`,
      headers: { 'Content-Type': 'application/json', Authorization: authorization },
      body: { body: redactText(body) },
      timeoutMs: this.options.timeoutMs,
      fetchImpl: this.options.fetchImpl,
    });
    return { commentId: String(commentResponseSchema.parse(reply).id) };
  }
}
