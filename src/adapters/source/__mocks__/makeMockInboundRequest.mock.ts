import { createHmac } from 'node:crypto';
import type { InboundRequest } from '../../../ports/source';

/** Invented secrets, long enough for the config rules; never used outside tests. */
export const MOCK_SOURCE_SECRET = 'test-source-signing-secret';
export const MOCK_SVIX_SECRET = `whsec_${Buffer.from('sample-signing-key-0001').toString('base64')}`;

/** Fixed clock for every source test: 2026-10-22T09:00:00Z, which is 1792659600 in Unix seconds. */
export const MOCK_NOW = new Date('2026-10-22T09:00:00.000Z');
export const MOCK_NOW_SECONDS = '1792659600';

export function makeMockInboundRequest(overrides: Partial<InboundRequest> = {}): InboundRequest {
  return { headers: {}, rawBody: Buffer.from('{}'), path: '/sources/test', ...overrides };
}

/** A body signed the way GitHub, Jira, Sentry and our generic-json format sign: hex HMAC-SHA256 of the raw bytes. */
export function makeMockHexSignedRequest(body: unknown, header: string, prefix: string, extraHeaders: Record<string, string> = {}, secret = MOCK_SOURCE_SECRET): InboundRequest {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = `${prefix}${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
  return makeMockInboundRequest({ rawBody, headers: { [header]: signature, ...extraHeaders } });
}

/** Signed per the Svix scheme incident.io documents: base64 HMAC of `id.timestamp.body`, keyed by the decoded secret. */
export function makeMockSvixSignedRequest(body: unknown, timestamp = MOCK_NOW_SECONDS, secret = MOCK_SVIX_SECRET): InboundRequest {
  const rawBody = Buffer.from(JSON.stringify(body));
  const id = 'msg_sample0001';
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody.toString('utf8')}`).digest('base64');
  return makeMockInboundRequest({ rawBody, headers: { 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` } });
}

export function makeMockBasicAuthRequest(body: unknown, password = MOCK_SOURCE_SECRET): InboundRequest {
  const credentials = Buffer.from(`hook:${password}`).toString('base64');
  return makeMockInboundRequest({ rawBody: Buffer.from(JSON.stringify(body)), headers: { authorization: `Basic ${credentials}` } });
}
