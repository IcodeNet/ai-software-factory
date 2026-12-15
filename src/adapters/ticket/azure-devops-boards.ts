/**
 * Azure Boards ticket adapter, comments only, built from Microsoft's published docs (read 2026-12-15):
 * - Update a work item with a JSON Patch document; the project part of the address is optional:
 *   https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/work-items/update?view=azure-devops-rest-7.1
 * - `System.History` holds the discussion; a value added to it is a new comment:
 *   https://learn.microsoft.com/en-us/azure/devops/boards/queries/history-and-auditing
 * - Personal access tokens are sent as basic auth with an empty user name:
 *   https://learn.microsoft.com/en-us/azure/devops/organizations/accounts/use-personal-access-tokens-to-authenticate
 * - Webhook `resource.url` is the work item's (or its update's) REST address:
 *   https://learn.microsoft.com/en-us/azure/devops/service-hooks/events#workitem.updated
 * Sent: one `add` of `/fields/System.History`. Read back: `rev`. Creating, editing and moving work items are not built yet; a dry-run create returns a preview with a warning.
 */
import { z } from 'zod';
import { redactText } from '../../events/redact';
import type { FetchLike } from '../../lib/http';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef } from '../../ports/ticket';
import { TicketUnavailableError } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';
import { commentOnlyDryRun, linkTail, trackerRequest, unsupported } from './tracker-http';

export const AZURE_DEVOPS_BOARDS_TICKET_ID = 'azure-devops-boards';
export const AZURE_DEVOPS_API_VERSION = '7.1';

const ID = /^\d{1,10}$/;
const RESOURCE = /^(https:\/\/[^\s?#]+?)\/_apis\/wit\/workItems\/(\d{1,10})(?:\/(?:updates|revisions)\/\d{1,10})?$/i;
const updateResponseSchema = z.looseObject({ rev: z.number().int() });

/** The work item's REST address from the payload's `resource.url`, only when it names the same work item id. */
export function boardsOriginOf(resourceUrl: unknown, id: string): string | undefined {
  const match = typeof resourceUrl === 'string' ? RESOURCE.exec(resourceUrl) : null;
  if (!match?.[1] || match[2] !== id || /\/\.\.?(\/|$)/.test(match[1])) return undefined;
  return `${match[1]}/_apis/wit/workItems/${id}`;
}

/** The work item id, only when the origin link is under the configured organisation (one collection or project part allowed, percent-encoded or not). */
export function boardsRefOf(origin: string | undefined, organisationUrl: string | undefined): string | undefined {
  const tail = linkTail(origin, organisationUrl);
  const match = tail === undefined ? null : /^(?:[A-Za-z0-9_%-]{1,200}\/)?_apis\/wit\/workItems\/(\d{1,10})$/.exec(tail);
  return match?.[1];
}

/** The work item an event from the azure-devops-boards source came from, bound to the event's own id. */
export function boardsEventRefOf(event: Pick<WorkEvent, 'id' | 'source' | 'links'>, organisationUrl: string | undefined): string | undefined {
  if (event.source !== AZURE_DEVOPS_BOARDS_TICKET_ID) return undefined;
  const id = boardsRefOf(event.links.find((link) => link.rel === 'origin')?.url, organisationUrl);
  return id !== undefined && event.id === `${AZURE_DEVOPS_BOARDS_TICKET_ID}:ADO-${id}` ? id : undefined;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/\n/g, '<br>');
}

export interface BoardsTicketOptions {
  organisationUrl: string;
  token: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export class BoardsTicketAdapter implements TicketPort {
  readonly id = AZURE_DEVOPS_BOARDS_TICKET_ID;

  constructor(private readonly options: BoardsTicketOptions) {}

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

  /** The discussion field is HTML, so the text is escaped before it is sent. */
  async comment(ref: string, body: string): Promise<{ commentId: string }> {
    if (!ID.test(ref)) throw new TicketUnavailableError(this.id, 'ref must be a work item number such as 42');
    const reply = await trackerRequest(this.id, {
      method: 'PATCH',
      url: `${this.options.organisationUrl.replace(/\/+$/, '')}/_apis/wit/workitems/${ref}?api-version=${AZURE_DEVOPS_API_VERSION}`,
      headers: { 'Content-Type': 'application/json-patch+json', Authorization: `Basic ${Buffer.from(`:${this.options.token}`).toString('base64')}` },
      body: [{ op: 'add', path: '/fields/System.History', value: escapeHtml(redactText(body)) }],
      timeoutMs: this.options.timeoutMs,
      fetchImpl: this.options.fetchImpl,
    });
    return { commentId: `${ref}#rev${updateResponseSchema.parse(reply).rev}` };
  }
}
