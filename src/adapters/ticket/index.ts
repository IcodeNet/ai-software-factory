import type { TICKET_ADAPTER_IDS } from '../../config/env';
import type { TicketPort } from '../../ports/ticket';
import { FileTicketAdapter } from './file';
import { GITHUB_ISSUES_TICKET_ID, GithubIssuesTicketAdapter } from './github-issues';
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
    if (!settings.TICKET_TOKEN) throw new Error('TICKET_TOKEN is required when TICKET_ADAPTER=github-issues');
    return new GithubIssuesTicketAdapter({ token: settings.TICKET_TOKEN });
  }
  return new FileTicketAdapter({ dir: settings.TICKET_DIR });
}
