import type { TICKET_ADAPTER_IDS } from '../../config/env';
import type { TicketPort } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';
import { FileTicketAdapter } from './file';
import { GITHUB_ISSUES_TICKET_ID, GithubIssuesTicketAdapter, githubIssueRefOf } from './github-issues';
import { StdoutTicketAdapter } from './stdout';

export type TicketAdapterId = (typeof TICKET_ADAPTER_IDS)[number];

export interface TicketSettings {
  TICKET_ADAPTER: TicketAdapterId;
  TICKET_DIR: string;
  TICKET_TOKEN?: string;
}

export function buildTicketAdapter(settings: TicketSettings): TicketPort {
  if (settings.TICKET_ADAPTER === 'stdout') return new StdoutTicketAdapter();
  if (settings.TICKET_ADAPTER === GITHUB_ISSUES_TICKET_ID) {
    const ticketToken = settings.TICKET_TOKEN;
    if (!ticketToken) throw new Error('TICKET_TOKEN is required when TICKET_ADAPTER=github-issues');
    return new GithubIssuesTicketAdapter({ token: ticketToken });
  }
  return new FileTicketAdapter({ dir: settings.TICKET_DIR });
}

/**
 * The ref, in the ticket adapter's own form, of the ticket an event came from; undefined when this adapter cannot
 * comment there. `stdout` prints any ticket's comment; `file` only holds tickets it created itself.
 */
export function originTicketRef(adapter: TicketAdapterId, event: Pick<WorkEvent, 'kind' | 'source' | 'links' | 'correlationId'>): string | undefined {
  if (event.kind !== 'ticket') return undefined;
  if (adapter === GITHUB_ISSUES_TICKET_ID) return githubIssueRefOf(event);
  if (adapter === 'stdout') return event.correlationId;
  return undefined;
}
