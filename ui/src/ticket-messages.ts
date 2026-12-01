import type { ApiError } from './api';

export interface SentTicket {
  id: string;
  status?: string;
  accepted?: number;
  ignored?: boolean;
}

/** One plain sentence about what happened to the ticket, and what to look at next. */
export function sentMessage(answer: SentTicket): string {
  if (answer.ignored === true) return `The gateway read ${answer.id} but no rule picks it up, so nothing will run for it.`;
  if (answer.status === 'duplicate') return `${answer.id} was already sent. Nothing new was queued.`;
  return `Sent as ${answer.id}. The gateway queued it. Watch the Dashboard for its state and result.`;
}

/** The refusal in words a person can act on. A signature refusal usually means the two secrets differ. */
export function refusalMessage(error: ApiError): string {
  if (error.status === 401) return `${error.error}. The WEBHOOK_SECRET in the shell that started this page probably differs from the gateway's.`;
  if (error.status === 409) return `${error.error}. This id was already used with a different body.`;
  if (error.status === 413) return 'The ticket is too large for the gateway.';
  return error.error;
}
