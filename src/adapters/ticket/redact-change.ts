import { redactText } from '../../events/redact';
import type { TicketUpdate } from '../../ports/ticket';

/** Free-text fields of an update may carry a secret pasted into a ticket; labels and ids cannot. */
export function redactChange(change: TicketUpdate): TicketUpdate {
  return {
    ...change,
    ...(change.title === undefined ? {} : { title: redactText(change.title) }),
    ...(change.body === undefined ? {} : { body: redactText(change.body) }),
  };
}
