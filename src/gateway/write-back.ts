import { buildChatReply, CHAT_SOURCE_IDS } from '../adapters/source';
import type { SourceId } from '../adapters/source';
import { mismatchedEventHost, mismatchedWorkItemHost, originTicketRef, originWorkItemRef, trackerUrlOf, type TicketAdapterId } from '../adapters/ticket';
import { redactText } from '../events/redact';
import type { Logger } from '../logging/logger';
import type { LabelledWorkEvent } from '../ports/source';
import type { WorkItem } from '../ports/work-item';
import { TicketUnavailableError, type TicketPort } from '../ports/ticket';
import { writeBackText } from './job-result';

/** A job's input: an event from a source, or a work item from the legacy tracker route. */
type JobInput = Pick<LabelledWorkEvent, 'id'> & Partial<Pick<LabelledWorkEvent, 'source'>>;

export interface WriteBackDeps<T extends JobInput> {
  /** A tracker, or a chat thread reply; only `comment` is used. */
  ticket: Pick<TicketPort, 'id' | 'comment'>;
  /** The ticket's ref in the adapter's own form, or undefined when the adapter cannot comment on where the job came from. */
  refFor: (input: T) => string | undefined;
  /** The host of a ticket address that names this tracker but is not under TICKET_URL, so the skip is logged where an operator sees it. */
  mismatchedHost?: (input: T) => string | undefined;
  logger: Logger;
}

/** Posts one job's result back on the ticket it came from. */
export type WriteBack<T extends JobInput = LabelledWorkEvent> = (input: T, outcome: unknown) => Promise<void>;

/**
 * A side effect after the result is known: it never throws, so a tracker that is down never fails the job.
 * Each run is posted at most once. A run is keyed by its input object, which is built once per delivery and once per
 * recovery, so the same ticket sent again (a tracker id never changes) gets a fresh comment for its fresh result.
 */
export function createWriteBack<T extends JobInput>(deps: WriteBackDeps<T>): WriteBack<T> {
  const posted = new WeakSet<T>();
  return async (input, outcome) => {
    const log = deps.logger.child({ eventId: input.id, ...(input.source === undefined ? {} : { source: input.source }), ticketAdapter: deps.ticket.id });
    if (posted.has(input)) return;
    const ref = deps.refFor(input);
    if (ref === undefined) {
      const host = deps.mismatchedHost?.(input);
      if (host !== undefined) log.info({ ticketHost: host, fix: 'set TICKET_URL to the address this ticket came from' }, 'write-back skipped: the ticket address is not under TICKET_URL');
      else log.debug('write-back skipped: the ticket adapter cannot comment where this event came from');
      return;
    }
    const body = writeBackText(outcome);
    if (body === undefined) {
      log.debug('write-back skipped: the job produced no result to post');
      return;
    }
    posted.add(input);
    try {
      const { commentId } = await deps.ticket.comment(ref, redactText(body));
      log.info({ commentId }, 'result posted back on the ticket');
    } catch (error) {
      posted.delete(input);
      const status = error instanceof TicketUnavailableError ? error.status : undefined;
      log.warn({ error: error instanceof Error ? error.name : 'unknown', ...(status === undefined ? {} : { status }) }, 'could not post the result back on the ticket; the job result is unchanged');
    }
  };
}

/** Runs a job, then posts its result; with no write-back it only runs the job. */
export function afterRun<T extends JobInput, R>(run: (input: T) => Promise<R>, writeBack: WriteBack<T> | undefined): (input: T) => Promise<R> {
  return async (input) => {
    const outcome = await run(input);
    await writeBack?.(input, outcome);
    return outcome;
  };
}

export interface WriteBackSettings {
  TICKET_WRITE_BACK: 'off' | 'on';
  TICKET_ADAPTER: TicketAdapterId;
  TICKET_URL?: string;
  VCS_ORG_URL?: string;
  SOURCE_ADAPTERS?: SourceId[];
  CHAT_REPLY_TOKEN?: string;
}

/** A chat ticket goes only to its thread: the tracker write-back skips every chat source's event, reply or not. */
function both<T extends JobInput>(first: WriteBack<T>, second: WriteBack<T> | undefined): WriteBack<T> {
  return second === undefined ? first : async (input, outcome) => {
    await first(input, outcome);
    await second(input, outcome);
  };
}

/** One write-back for routed events and one for the legacy tracker route's work items; both undefined when it is off. */
export function buildWriteBacks(settings: WriteBackSettings, ticket: TicketPort, logger: Logger): { event?: WriteBack<LabelledWorkEvent>; workItem?: WriteBack<WorkItem> } {
  if (settings.TICKET_WRITE_BACK !== 'on') return {};
  const adapter = settings.TICKET_ADAPTER;
  const trackerUrl = trackerUrlOf(settings);
  const chat = buildChatReply(settings);
  const chatWriteBack = chat === undefined ? undefined : createWriteBack<LabelledWorkEvent>({ ticket: chat.port, logger, refFor: chat.refFor });
  return {
    event: both(createWriteBack<LabelledWorkEvent>({ ticket, logger, refFor: (event) => (CHAT_SOURCE_IDS.includes(event.source) ? undefined : originTicketRef(adapter, event, trackerUrl)), mismatchedHost: (event) => mismatchedEventHost(adapter, event, trackerUrl) }), chatWriteBack),
    workItem: createWriteBack<WorkItem>({ ticket, logger, refFor: (item) => originWorkItemRef(adapter, item, trackerUrl), mismatchedHost: (item) => mismatchedWorkItemHost(adapter, item, trackerUrl) }),
  };
}
