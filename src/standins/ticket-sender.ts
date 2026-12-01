import { signBody } from '../gateway/webhook';

export interface StandInTicket {
  key: string;
  summary: string;
  description?: string;
}

export interface SentTicket {
  status: number;
  body: unknown;
}

/** Posts one Jira-shaped ticket to the gateway, signed with the shared webhook secret the way a real sender signs it. */
export async function sendTicket(gatewayUrl: string, secret: string, ticket: StandInTicket, signature: 'valid' | 'wrong' = 'valid'): Promise<SentTicket> {
  const raw = Buffer.from(JSON.stringify({ issue: { key: ticket.key, fields: { summary: ticket.summary, description: ticket.description ?? '' } } }));
  const signed = signBody(raw, signature === 'valid' ? secret : `${secret}-wrong`);
  const response = await fetch(`${gatewayUrl.replace(/\/+$/, '')}/webhooks/jira-or-ado`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signed }, body: raw });
  return { status: response.status, body: await response.json().catch(() => undefined) };
}
