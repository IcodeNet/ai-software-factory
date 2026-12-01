import { createHmac, randomUUID } from 'node:crypto';

export const TICKET_KINDS = ['ticket', 'defect', 'alert', 'change', 'signal'] as const;
export type TicketKind = (typeof TICKET_KINDS)[number];

export const SIGNATURE_HEADER = 'x-factory-signature-256';
const MAX_TITLE = 1000;
const MAX_BODY = 100_000;

export interface TicketInput {
  title: unknown;
  body: unknown;
  kind: unknown;
}

export type BuiltTicket = { ok: true; id: string; raw: string; signatureFor: (secret: string) => string } | { ok: false; error: string };

/** Turns what the form sent into the neutral JSON the gateway reads, or says what is wrong with it. The id is made here so a retry is a new ticket. */
export function buildTicket(input: TicketInput, newId: () => string = () => randomUUID().slice(0, 8)): BuiltTicket {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const body = typeof input.body === 'string' ? input.body : '';
  const kind = TICKET_KINDS.find((candidate) => candidate === input.kind);
  if (title === '') return { ok: false, error: 'the ticket needs a title' };
  if (title.length > MAX_TITLE) return { ok: false, error: `the title is longer than ${MAX_TITLE} characters` };
  if (body.length > MAX_BODY) return { ok: false, error: `the description is longer than ${MAX_BODY} characters` };
  if (kind === undefined) return { ok: false, error: `the kind must be one of: ${TICKET_KINDS.join(', ')}` };
  const id = `ui-${newId()}`;
  const raw = JSON.stringify({ version: 1, id, kind, title, body });
  return { ok: true, id, raw, signatureFor: (secret) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` };
}
