import type { TICKET_ADAPTER_IDS } from '../../config/env';
import type { TicketPort } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';
import type { WorkItem } from '../../ports/work-item';
import { AZURE_DEVOPS_BOARDS_TICKET_ID, BoardsTicketAdapter, boardsEventRefOf, boardsRefOf } from './azure-devops-boards';
import { FileTicketAdapter } from './file';
import { GITHUB_ISSUES_TICKET_ID, GithubIssuesTicketAdapter, githubIssueRefOf } from './github-issues';
import { JIRA_TICKET_ID, JiraTicketAdapter, jiraEventRefOf, jiraRefOf } from './jira';
import { StdoutTicketAdapter } from './stdout';
import { linkHost } from './tracker-http';

export type TicketAdapterId = (typeof TICKET_ADAPTER_IDS)[number];

export interface TicketSettings {
  TICKET_ADAPTER: TicketAdapterId;
  TICKET_DIR: string;
  TICKET_TOKEN?: string;
  TICKET_URL?: string;
  TICKET_USER?: string;
  VCS_ORG_URL?: string;
}

/** Adapters that can comment on a ticket but not create one yet. */
export const COMMENT_ONLY_TICKET_ADAPTERS: ReadonlySet<string> = new Set([JIRA_TICKET_ID, AZURE_DEVOPS_BOARDS_TICKET_ID]);

/** The tracker's own address; the boards adapter reuses the organisation address of the pull request settings when TICKET_URL is unset. */
export function trackerUrlOf(settings: Pick<TicketSettings, 'TICKET_ADAPTER' | 'TICKET_URL' | 'VCS_ORG_URL'>): string | undefined {
  return settings.TICKET_URL ?? (settings.TICKET_ADAPTER === AZURE_DEVOPS_BOARDS_TICKET_ID ? settings.VCS_ORG_URL : undefined);
}

export function buildTicketAdapter(settings: TicketSettings): TicketPort {
  if (settings.TICKET_ADAPTER === 'stdout') return new StdoutTicketAdapter();
  if (settings.TICKET_ADAPTER === GITHUB_ISSUES_TICKET_ID) {
    const ticketToken = settings.TICKET_TOKEN;
    if (!ticketToken) throw new Error('TICKET_TOKEN is required when TICKET_ADAPTER=github-issues');
    return new GithubIssuesTicketAdapter({ token: ticketToken });
  }
  if (COMMENT_ONLY_TICKET_ADAPTERS.has(settings.TICKET_ADAPTER)) {
    const ticketToken = settings.TICKET_TOKEN;
    const url = trackerUrlOf(settings);
    if (!ticketToken || !url) throw new Error(`TICKET_TOKEN and TICKET_URL are required when TICKET_ADAPTER=${settings.TICKET_ADAPTER}`);
    if (settings.TICKET_ADAPTER === JIRA_TICKET_ID) return new JiraTicketAdapter({ siteUrl: url, token: ticketToken, ...(settings.TICKET_USER === undefined ? {} : { user: settings.TICKET_USER }) });
    return new BoardsTicketAdapter({ organisationUrl: url, token: ticketToken });
  }
  return new FileTicketAdapter({ dir: settings.TICKET_DIR });
}

/**
 * The ref, in the ticket adapter's own form, of the ticket an event came from; undefined when this adapter cannot
 * comment there. `stdout` prints any ticket's comment; `file` only holds tickets it created itself.
 */
export function originTicketRef(adapter: TicketAdapterId, event: Pick<WorkEvent, 'id' | 'kind' | 'source' | 'links' | 'correlationId'>, trackerUrl?: string): string | undefined {
  if (event.kind !== 'ticket') return undefined;
  if (adapter === GITHUB_ISSUES_TICKET_ID) return githubIssueRefOf(event);
  if (adapter === JIRA_TICKET_ID) return jiraEventRefOf(event, trackerUrl);
  if (adapter === AZURE_DEVOPS_BOARDS_TICKET_ID) return boardsEventRefOf(event, trackerUrl);
  if (adapter === 'stdout') return event.correlationId;
  return undefined;
}

/**
 * The same for a ticket from the legacy tracker webhook route: its origin link must be on the configured tracker
 * and name the item's own id. Items without a link (scan tickets, the ticket form, jobs stored before) get nothing.
 */
export function originWorkItemRef(adapter: TicketAdapterId, item: Pick<WorkItem, 'id' | 'origin'>, trackerUrl?: string): string | undefined {
  if (adapter === 'stdout') return item.origin === undefined ? undefined : item.id;
  if (adapter === JIRA_TICKET_ID) {
    const key = jiraRefOf(item.origin, trackerUrl);
    return key === item.id ? key : undefined;
  }
  if (adapter === AZURE_DEVOPS_BOARDS_TICKET_ID) {
    const id = boardsRefOf(item.origin, trackerUrl);
    return id !== undefined && item.id === `ADO-${id}` ? id : undefined;
  }
  return undefined;
}

/** The host of an event's address when it came from this adapter's tracker but is not under TICKET_URL; for the operator's log. */
export function mismatchedEventHost(adapter: TicketAdapterId, event: Pick<WorkEvent, 'id' | 'kind' | 'source' | 'links' | 'correlationId'>, trackerUrl?: string): string | undefined {
  if (!COMMENT_ONLY_TICKET_ADAPTERS.has(adapter) || event.source !== adapter || originTicketRef(adapter, event, trackerUrl) !== undefined) return undefined;
  return linkHost(event.links.find((link) => link.rel === 'origin')?.url);
}

/** The same for a legacy tracker route item that kept an address. */
export function mismatchedWorkItemHost(adapter: TicketAdapterId, item: Pick<WorkItem, 'id' | 'origin'>, trackerUrl?: string): string | undefined {
  if (!COMMENT_ONLY_TICKET_ADAPTERS.has(adapter) || originWorkItemRef(adapter, item, trackerUrl) !== undefined) return undefined;
  return linkHost(item.origin);
}
