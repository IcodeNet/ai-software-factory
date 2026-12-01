import { runTicketToPr, type PipelineDeps, type TicketOutcome } from '../workflows/ticket-to-pr';
import type { WorkItem } from '../ports/work-item';

export { branchNames, initialPrompt, lessonsSection, pullRequestBody, type PipelineDeps, type TicketOutcome, type Workspace } from '../workflows/ticket-to-pr';

/** Steps 2-10 for one ticket, run as the `ticket-to-pr` workflow. Ticket text is never logged; only the id and outcome are. */
export async function processTicket(item: WorkItem, deps: PipelineDeps): Promise<TicketOutcome> {
  return runTicketToPr(item, deps);
}
