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

/** Signed per Slack's v0 scheme: hex HMAC of `v0:timestamp:body`, sent as `v0=<hex>`. */
export function makeMockSlackSignedRequest(body: unknown, timestamp = MOCK_NOW_SECONDS, secret = MOCK_SOURCE_SECRET): InboundRequest {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody.toString('utf8')}`).digest('hex')}`;
  return makeMockInboundRequest({ rawBody, headers: { 'x-slack-request-timestamp': timestamp, 'x-slack-signature': signature } });
}

/** An invented `app_mention` callback from the Acme Widgets workspace; the app's own user is U0BOT0001. */
export function makeMockSlackMention(event: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'event_callback',
    team_id: 'T0ACME001',
    event_id: 'Ev0SAMPLE0001',
    authorizations: [{ user_id: 'U0BOT0001', is_bot: true }],
    event: { type: 'app_mention', user: 'U0PERSON01', text: '<@U0BOT0001> Add a greet helper\nIt should say hello.', channel: 'C0WIDGETS1', ts: '1792659500.000100', ...event },
  };
}

/** An invented outgoing-webhook security token: base64, as Teams shows it. */
export const MOCK_TEAMS_TOKEN = Buffer.from('sample-teams-signing-key-0001').toString('base64');
export const MOCK_TEAMS_TENANT = 'a1b2c3d4-0000-4000-8000-000000000001';

/** Signed per the outgoing-webhook scheme: base64 HMAC of the raw body, keyed with the decoded token, sent as `HMAC <base64>`. */
export function makeMockTeamsSignedRequest(body: unknown, token = MOCK_TEAMS_TOKEN): InboundRequest {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = createHmac('sha256', Buffer.from(token, 'base64')).update(rawBody).digest('base64');
  return makeMockInboundRequest({ rawBody, headers: { authorization: `HMAC ${signature}` } });
}

/** An invented channel message from the Acme Widgets tenant that mentions the webhook `Factory` (id 28:0000-factory). */
export function makeMockTeamsMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'message',
    id: '1792659500100',
    timestamp: '2026-10-22T08:59:50.000Z',
    channelId: 'msteams',
    textFormat: 'plain',
    text: '<at>Factory</at> Add a greet helper\nIt should say hello.',
    from: { id: '29:0000-person-01', name: 'Sam Example', aadObjectId: '00000000-0000-4000-8000-00000000a001' },
    conversation: { id: '19:widgets@thread.skype;messageid=1792659500100', conversationType: 'channel', tenantId: MOCK_TEAMS_TENANT },
    entities: [{ type: 'mention', mentioned: { id: '28:0000-factory', name: 'Factory' }, text: '<at>Factory</at>' }],
    channelData: { teamsChannelId: '19:widgets@thread.skype', tenant: { id: MOCK_TEAMS_TENANT } },
    ...overrides,
  };
}
