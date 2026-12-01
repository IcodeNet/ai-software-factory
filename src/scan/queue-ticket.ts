import type { DryRunDraft, TicketDraft, TicketPort, TicketRef } from '../ports/ticket';
import type { WorkItem } from '../ports/work-item';

/** The id of the queue the draft went into, the way a tracker answers with a ticket key. */
export type SubmitWorkItem = (item: WorkItem) => 'accepted' | 'duplicate' | 'closed';

const SAFE_ID = /[^A-Za-z0-9._-]+/g;

/** A stable id from the scan's correlation id, so the same suggestion queued twice is a duplicate, not a second PR. */
export function workItemId(draft: TicketDraft): string {
  return `improve-${draft.correlationId.split(':').at(-1) ?? 'item'}`.replace(SAFE_ID, '-').slice(0, 80);
}

export function workItemFrom(draft: TicketDraft): WorkItem {
  return { id: workItemId(draft), title: draft.title, description: draft.body, acceptanceCriteria: 'The change described above is made, and the existing checks pass.' };
}

/**
 * The "auto" mode of self-improvement: a scan's ticket goes straight into the factory's own queue, so it runs through
 * the normal ticket-to-PR path (verify, review, and a pull request that is never merged by the factory). A dry run
 * still sends nothing, exactly as with a tracker.
 */
export function createQueueTicketAdapter(submit: SubmitWorkItem): Pick<TicketPort, 'create'> {
  function create(draft: TicketDraft, options: { dryRun: true }): Promise<DryRunDraft>;
  function create(draft: TicketDraft, options?: { dryRun?: false }): Promise<TicketRef>;
  async function create(draft: TicketDraft, options?: { dryRun?: boolean }): Promise<DryRunDraft | TicketRef> {
    const item = workItemFrom(draft);
    if (options?.dryRun === true) return { mode: 'dry-run', draft, wouldSend: item, warnings: [] };
    const result = submit(item);
    if (result === 'closed') throw new Error('the factory queue is closed; the suggestion was not queued');
    return { ref: item.id, url: `queue:${item.id}` };
  }
  return { create };
}
