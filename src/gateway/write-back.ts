import { redactText } from '../events/redact';
import type { Logger } from '../logging/logger';
import type { LabelledWorkEvent } from '../ports/source';
import type { TicketPort } from '../ports/ticket';
import { writeBackText } from './job-result';

/** How many posted job keys are remembered; enough for a long run of queued tickets, small enough to stay in memory. */
const REMEMBERED_POSTS = 1000;

export interface WriteBackDeps {
  ticket: TicketPort;
  /** The ticket's ref in the adapter's own form, or undefined when the adapter cannot comment on where the event came from. */
  refFor: (event: LabelledWorkEvent) => string | undefined;
  logger: Logger;
}

/** Posts one job's result back on the ticket it came from. */
export type WriteBack = (event: LabelledWorkEvent, outcome: unknown) => Promise<void>;

/**
 * A side effect after the result is known: it never throws, so a tracker that is down never fails the job.
 * Each event id is posted at most once per process; a job that runs again after a restart does the work again
 * and so gets a fresh comment for its fresh result.
 */
export function createWriteBack(deps: WriteBackDeps): WriteBack {
  const posted = new Set<string>();
  return async (event, outcome) => {
    const log = deps.logger.child({ eventId: event.id, source: event.source, ticketAdapter: deps.ticket.id });
    if (posted.has(event.id)) return;
    const ref = deps.refFor(event);
    if (ref === undefined) {
      log.debug('write-back skipped: the ticket adapter cannot comment where this event came from');
      return;
    }
    const body = writeBackText(outcome);
    if (body === undefined) {
      log.debug('write-back skipped: the job produced no result to post');
      return;
    }
    posted.add(event.id);
    if (posted.size > REMEMBERED_POSTS) posted.delete(posted.values().next().value ?? event.id);
    try {
      const { commentId } = await deps.ticket.comment(ref, redactText(body));
      log.info({ commentId }, 'result posted back on the ticket');
    } catch (error) {
      posted.delete(event.id);
      log.warn({ error: error instanceof Error ? error.name : 'unknown' }, 'could not post the result back on the ticket; the job result is unchanged');
    }
  };
}
