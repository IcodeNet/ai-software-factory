import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { SqliteDeliveryIdStore } from '../ledger/delivery-ids';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { SourceAuthError, SourcePayloadError, type SourcePort } from '../ports/source';
import { makeMockTicketTemplate } from '../templates/__mocks__/makeMockTicketTemplate.mock';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { createApp, WEBHOOK_PATH, type IntakeGuards } from './app';
import { signBody } from './webhook';
import { createSlackSource } from '../adapters/source/slack';
import { makeMockSlackMention, makeMockSlackSignedRequest, makeMockTeamsMessage, makeMockTeamsSignedRequest, MOCK_TEAMS_TENANT, MOCK_TEAMS_TOKEN } from '../adapters/source/__mocks__/makeMockInboundRequest.mock';
import { createTeamsSource } from '../adapters/source/teams';

const SECRET = 'test-secret-0123456789';
const JIRA_EVENT = JSON.stringify({ issue: { key: 'PROJ-1', fields: { summary: 'Add greet helper' } } });

function makeApp(overrides: { ready?: boolean; submitResult?: 'accepted' | 'duplicate' | 'closed' } = {}) {
  const submit = vi.fn(() => overrides.submitResult ?? ('accepted' as const));
  const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => overrides.ready ?? true, submit });
  return { app, submit };
}

describe('createApp', () => {
  it('should report ok when /healthz is called', async () => {
    const { app } = makeApp();

    const response = await request(app).get('/healthz');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok' });
  });

  it('should report 503 on /readyz when a dependency is not ready', async () => {
    const { app } = makeApp({ ready: false });

    const response = await request(app).get('/readyz');

    expect(response.status).toBe(503);
  });

  it('should answer already queued when the submit finds the ticket plan in flight', async () => {
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit: vi.fn(async () => 'duplicate' as const) });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Hub-Signature', signBody(Buffer.from(JIRA_EVENT), SECRET)).send(JIRA_EVENT);

    expect([response.status, response.body]).toEqual([202, { status: 'already_queued', ticketId: 'PROJ-1' }]);
  });

  it('should answer 500 when recording the delivery id fails after a submit that answered later', async () => {
    const deliveryIds = { check: vi.fn(() => 'new' as const), remember: vi.fn(() => { throw new Error('database is locked'); }), purgeExpired: vi.fn(() => 0), close: vi.fn() };
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit: vi.fn(async () => 'accepted' as const), intake: { deliveryIds, rateLimitPerMinute: 0, maxAgeSeconds: 0 } });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Hub-Signature', signBody(Buffer.from(JIRA_EVENT), SECRET)).set('X-Atlassian-Webhook-Identifier', 'delivery-1').send(JIRA_EVENT);

    expect(response.status).toBe(500);
  });

  it('should answer 500 and queue nothing when the plan lookup at the submit fails', async () => {
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit: vi.fn(async () => Promise.reject(new Error('database is locked'))) });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Hub-Signature', signBody(Buffer.from(JIRA_EVENT), SECRET)).send(JIRA_EVENT);

    expect(response.status).toBe(500);
  });

  it('should queue the ticket and return 202 when the webhook is correctly signed', async () => {
    const { app, submit } = makeApp();

    const response = await request(app)
      .post(WEBHOOK_PATH)
      .set('Content-Type', 'application/json')
      .set('X-Hub-Signature', signBody(Buffer.from(JIRA_EVENT), SECRET))
      .send(JIRA_EVENT);

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'queued', ticketId: 'PROJ-1' });
    expect(submit).toHaveBeenCalledWith({ id: 'PROJ-1', title: 'Add greet helper', description: '', acceptanceCriteria: '' });
  });

  it('should return 401 and queue nothing when the signature is wrong', async () => {
    const { app, submit } = makeApp();

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Hub-Signature', 'sha256=deadbeef').send(JIRA_EVENT);

    expect(response.status).toBe(401);
    expect(submit).not.toHaveBeenCalled();
  });

  it('should return 400 when a signed payload is not a work item', async () => {
    const { app } = makeApp();
    const body = JSON.stringify({ hello: 'world' });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).send(body);

    expect(response.status).toBe(400);
  });

  it('should return 200 and queue nothing when the tracker echoes the factory\'s own comment', async () => {
    const { app, submit } = makeApp();
    const body = JSON.stringify({ comment: { body: 'Update from the software factory:' }, issue: { key: 'PROJ-1', fields: { summary: 'Add greet helper' } } });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).send(body);

    expect(response.status).toBe(200);
    expect(submit).not.toHaveBeenCalled();
  });

  it('should return 413 when the body is larger than the limit', async () => {
    const { app } = makeApp();
    const body = JSON.stringify({ issue: { key: 'PROJ-1', fields: { summary: 'x'.repeat(2000) } } });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).send(body);

    expect(response.status).toBe(413);
  });

  it('should return 503 when the gateway is shutting down', async () => {
    const { app } = makeApp({ submitResult: 'closed' });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).send(JIRA_EVENT);

    expect(response.status).toBe(503);
  });

  it('should return 400 with the missing field names and queue nothing when the item fails its template', async () => {
    const submit = vi.fn(() => 'accepted' as const);
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit, templates: { ticket: makeMockTicketTemplate() } });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).send(JIRA_EVENT);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'work item does not match the ticket template', missing: ['acceptanceCriteria'], unclear: [] });
    expect(submit).not.toHaveBeenCalled();
  });

  it('should queue the item with criteria taken from the description when it matches its template', async () => {
    const submit = vi.fn(() => 'accepted' as const);
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit, templates: { ticket: makeMockTicketTemplate() } });
    const body = JSON.stringify({ issue: { key: 'PROJ-2', fields: { summary: 'Add greet helper', description: 'Acceptance criteria\n- greet works' } } });

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).send(body);

    expect(response.status).toBe(202);
    expect(submit).toHaveBeenCalledWith({ id: 'PROJ-2', title: 'Add greet helper', description: 'Acceptance criteria\n- greet works', acceptanceCriteria: '- greet works' });
  });
});

describe('createApp inbound sources', () => {
  const makeInboundApp = (handleWebhook: SourcePort['handleWebhook'], submitResult: 'accepted' | 'duplicate' | 'closed' = 'accepted') => {
    const submit = vi.fn(() => submitResult);
    const source: SourcePort = { id: 'demo', handleWebhook };
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit: vi.fn(() => 'accepted' as const), inbound: { sources: new Map([['demo', source]]), submit } });
    return { app, submit };
  };

  it('should return 202 and submit each event when the source accepts the request', async () => {
    const { app, submit } = makeInboundApp(async () => [makeMockWorkEvent({ id: 'a' }), makeMockWorkEvent({ id: 'b' })]);

    const response = await request(app).post('/sources/demo').set('Content-Type', 'application/json').send('{}');

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ status: 'queued', accepted: 2, ignored: false });
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('should return 202 with ignored true and submit nothing when the source returns no events', async () => {
    const { app, submit } = makeInboundApp(async () => []);

    const response = await request(app).post('/sources/demo').set('Content-Type', 'application/json').send('{}');

    expect(response.body).toEqual({ status: 'queued', accepted: 0, ignored: true });
    expect(submit).not.toHaveBeenCalled();
  });

  it('should return 401 and submit nothing when the source rejects the signature', async () => {
    const { app, submit } = makeInboundApp(async () => {
      throw new SourceAuthError('demo', 'bad signature');
    });

    const response = await request(app).post('/sources/demo').set('Content-Type', 'application/json').send('{}');

    expect(response.status).toBe(401);
    expect(submit).not.toHaveBeenCalled();
  });

  it('should return 400 with the issues when the source cannot read the payload', async () => {
    const { app } = makeInboundApp(async () => {
      throw new SourcePayloadError('demo', ['kind: invalid']);
    });

    const response = await request(app).post('/sources/demo').set('Content-Type', 'application/json').send('{}');

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'payload not accepted', issues: ['kind: invalid'] });
  });

  it('should return 404 when the source id is not enabled', async () => {
    const { app } = makeInboundApp(async () => []);

    const response = await request(app).post('/sources/other').set('Content-Type', 'application/json').send('{}');

    expect(response.status).toBe(404);
  });

  it('should return 503 when the queue is closed', async () => {
    const { app } = makeInboundApp(async () => [makeMockWorkEvent()], 'closed');

    const response = await request(app).post('/sources/demo').set('Content-Type', 'application/json').send('{}');

    expect(response.status).toBe(503);
  });

  it('should return 404 for any source path when no inbound sources are configured', async () => {
    const { app } = makeApp();

    const response = await request(app).post('/sources/demo').set('Content-Type', 'application/json').send('{}');

    expect(response.status).toBe(404);
  });
});

describe('createApp intake guards', () => {
  const NOW = Date.parse('2026-10-22T09:00:00.000Z');
  const deliveryIds = () => new SqliteDeliveryIdStore(':memory:', { ttlMinutes: 60, now: () => new Date(NOW) });

  const makeGuardedApp = (intake: IntakeGuards) => {
    const submit = vi.fn(() => 'accepted' as const);
    const inboundSubmit = vi.fn(() => 'accepted' as const);
    const source: SourcePort = { id: 'incident-io', handleWebhook: async () => [makeMockWorkEvent()] };
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit, inbound: { sources: new Map([['incident-io', source]]), submit: inboundSubmit }, intake: { now: () => NOW, ...intake } });
    return { app, submit, inboundSubmit };
  };

  const postJira = (app: ReturnType<typeof createApp>, deliveryId: string) =>
    request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).set('X-Atlassian-Webhook-Identifier', deliveryId).send(JIRA_EVENT);

  it('should answer 200 duplicate and queue nothing when a Jira delivery id repeats inside the TTL', async () => {
    const { app, submit } = makeGuardedApp({ deliveryIds: deliveryIds() });
    await postJira(app, 'delivery-1');

    const response = await postJira(app, 'delivery-1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'duplicate', ticketId: 'PROJ-1' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('should queue a repeat delivery id when no delivery store is set', async () => {
    const { app, submit } = makeGuardedApp({});
    await postJira(app, 'delivery-1');

    const response = await postJira(app, 'delivery-1');

    expect(response.status).toBe(202);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('should answer 200 duplicate on a source route when its documented delivery id repeats', async () => {
    const { app, inboundSubmit } = makeGuardedApp({ deliveryIds: deliveryIds() });
    await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{}');

    const response = await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{}');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'duplicate' });
    expect(inboundSubmit).toHaveBeenCalledTimes(1);
  });

  it('should answer 409 conflict and queue nothing more when a Jira delivery id repeats with a different body', async () => {
    const { app, submit } = makeGuardedApp({ deliveryIds: deliveryIds() });
    await postJira(app, 'delivery-1');

    const response = await request(app).post(WEBHOOK_PATH).set('Content-Type', 'application/json').set('X-Factory-Token', SECRET).set('X-Atlassian-Webhook-Identifier', 'delivery-1').send(JSON.stringify({ issue: { key: 'PROJ-1', fields: { summary: 'Add greet helper, edited' } } }));

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ status: 'conflict', error: 'this delivery id was already used with a different body' });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('should echo the handshake answer and queue nothing when the source recognises a set-up request', async () => {
    const inboundSubmit = vi.fn(() => 'accepted' as const);
    const source: SourcePort = { id: 'chat', handshake: async () => ({ challenge: 'sample-challenge-1' }), handleWebhook: async () => [makeMockWorkEvent()] };
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit: vi.fn(), inbound: { sources: new Map([['chat', source]]), submit: inboundSubmit } });

    const response = await request(app).post('/sources/chat').send('{}');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ challenge: 'sample-challenge-1' });
    expect(inboundSubmit).not.toHaveBeenCalled();
  });

  it('should answer 200 duplicate when a source reads the same delivery id from a retried body', async () => {
    const inboundSubmit = vi.fn(() => 'accepted' as const);
    const source: SourcePort = { id: 'chat', deliveryId: () => 'Ev0SAMPLE0001', handleWebhook: async () => [makeMockWorkEvent()] };
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '1kb', isReady: () => true, submit: vi.fn(), inbound: { sources: new Map([['chat', source]]), submit: inboundSubmit }, intake: { now: () => NOW, deliveryIds: deliveryIds() } });
    await request(app).post('/sources/chat').send('{}');

    const response = await request(app).post('/sources/chat').send('{}');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'duplicate' });
    expect(inboundSubmit).toHaveBeenCalledTimes(1);
  });

  it('should answer a chat retry 200 duplicate when it is resent with a new signature after the first run finished', async () => {
    const finished = vi.fn(() => 'accepted' as const);
    const source = createSlackSource({ secret: 'test-source-signing-secret', workspaces: ['T0ACME001'], logger: makeMockLogger(), now: () => new Date(NOW) });
    const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '4kb', isReady: () => true, submit: vi.fn(), inbound: { sources: new Map([['slack', source]]), submit: finished }, intake: { now: () => NOW, deliveryIds: deliveryIds() } });
    const post = (signed: ReturnType<typeof makeMockSlackSignedRequest>) => request(app).post('/sources/slack').set(signed.headers as Record<string, string>).set('Content-Type', 'application/json').send(signed.rawBody.toString('utf8'));
    await post(makeMockSlackSignedRequest(makeMockSlackMention(), '1792659540'));

    const response = await post(makeMockSlackSignedRequest(makeMockSlackMention(), '1792659600'));

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'duplicate' });
    expect(finished).toHaveBeenCalledTimes(1);
  });

  describe('teams outgoing webhook route', () => {
    const TEAMS_NOW = Date.parse('2026-10-22T09:00:00.000Z');
    function makeTeamsApp(submit: () => 'accepted' | 'duplicate' | 'closed') {
      const source = createTeamsSource({ secret: MOCK_TEAMS_TOKEN, tenants: [MOCK_TEAMS_TENANT], logger: makeMockLogger(), now: () => new Date(TEAMS_NOW) });
      return createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '4kb', isReady: () => true, submit: vi.fn(), inbound: { sources: new Map([['teams', source]]), submit }, intake: { now: () => TEAMS_NOW, deliveryIds: deliveryIds() } });
    }
    const post = (app: ReturnType<typeof makeTeamsApp>, signed: ReturnType<typeof makeMockTeamsSignedRequest>) => request(app).post('/sources/teams').set(signed.headers as Record<string, string>).set('Content-Type', 'application/json').send(signed.rawBody.toString('utf8'));

    it('should answer 200 with a queued message at once and not wait for the run when the signature is valid', async () => {
      // The queue takes the job and returns at once; the run's promise is never part of the answer.
      const submit = vi.fn(() => 'accepted' as const);

      const response = await post(makeTeamsApp(submit), makeMockTeamsSignedRequest(makeMockTeamsMessage()));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ type: 'message', text: "Queued as ticket teams:1792659500100. The result is not posted back in this channel yet; see the factory's monitor page." });
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it('should answer 401 and queue nothing when the signature is wrong', async () => {
      const submit = vi.fn(() => 'accepted' as const);
      const signed = makeMockTeamsSignedRequest(makeMockTeamsMessage(), Buffer.from('another-teams-signing-key-01').toString('base64'));

      const response = await post(makeTeamsApp(submit), signed);

      expect(response.status).toBe(401);
      expect(response.body).toEqual({ error: 'invalid or missing signature' });
      expect(submit).not.toHaveBeenCalled();
    });

    it('should answer 401 without reading the body when the Authorization header is missing', async () => {
      const submit = vi.fn(() => 'accepted' as const);

      const response = await request(makeTeamsApp(submit)).post('/sources/teams').set('Content-Type', 'application/json').send('not json');

      expect(response.status).toBe(401);
      expect(submit).not.toHaveBeenCalled();
    });

    it('should queue a repeated message id once and answer the repeat already received', async () => {
      const submit = vi.fn(() => 'accepted' as const);
      const app = makeTeamsApp(submit);
      await post(app, makeMockTeamsSignedRequest(makeMockTeamsMessage()));

      const response = await post(app, makeMockTeamsSignedRequest(makeMockTeamsMessage()));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ type: 'message', text: 'This message was already received; it is not queued again.' });
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it('should answer a retry already received and queue nothing when the ledger holds its job but the receipt was never written', async () => {
      const submit = vi.fn(() => 'accepted' as const);
      const source = createTeamsSource({ secret: MOCK_TEAMS_TOKEN, tenants: [MOCK_TEAMS_TENANT], logger: makeMockLogger(), now: () => new Date(TEAMS_NOW) });
      const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '4kb', isReady: () => true, submit: vi.fn(), inbound: { sources: new Map([['teams', source]]), submit, alreadyRecorded: (id) => id === 'teams:1792659500100' }, intake: { now: () => TEAMS_NOW, deliveryIds: deliveryIds() } });

      const response = await post(app, makeMockTeamsSignedRequest(makeMockTeamsMessage()));

      expect(response.body).toEqual({ type: 'message', text: 'This message was already received; it is not queued again.' });
      expect(submit).not.toHaveBeenCalled();
    });

    it('should answer that nothing was queued when the tenant is not allowed', async () => {
      const submit = vi.fn(() => 'accepted' as const);

      const response = await post(makeTeamsApp(submit), makeMockTeamsSignedRequest(makeMockTeamsMessage({ channelData: { tenant: { id: 'b2c3d4e5-0000-4000-8000-000000000002' } } })));

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ type: 'message', text: 'Nothing was queued: this organisation is not allowed to start work here.' });
      expect(submit).not.toHaveBeenCalled();
    });

    it('should answer 404 when the teams source is not configured', async () => {
      const app = createApp({ logger: makeMockLogger(), webhookSecret: SECRET, bodyLimit: '4kb', isReady: () => true, submit: vi.fn(), inbound: { sources: new Map(), submit: vi.fn(() => 'accepted' as const) } });

      const response = await post(app, makeMockTeamsSignedRequest(makeMockTeamsMessage()));

      expect(response.status).toBe(404);
    });
  });

  it('should answer 409 conflict on a source route when its delivery id repeats with a different body', async () => {
    const { app, inboundSubmit } = makeGuardedApp({ deliveryIds: deliveryIds() });
    await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{"n":1}');

    const response = await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{"n":2}');

    expect(response.status).toBe(409);
    expect(inboundSubmit).toHaveBeenCalledTimes(1);
  });

  it('should not remember the new body when a conflicting delivery is refused', async () => {
    const { app } = makeGuardedApp({ deliveryIds: deliveryIds() });
    await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{"n":1}');
    await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{"n":2}');

    const third = await request(app).post('/sources/incident-io').set('webhook-id', 'msg_1').send('{"n":1}');

    expect(third.body).toEqual({ status: 'duplicate' });
  });

  it('should answer 429 with Retry-After when a source goes over its per-minute limit', async () => {
    const { app } = makeGuardedApp({ rateLimitPerMinute: 1 });
    await request(app).post('/sources/incident-io').send('{}');

    const response = await request(app).post('/sources/incident-io').send('{}');

    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBe('60');
  });

  it('should answer 429 on the legacy route when it goes over its per-minute limit', async () => {
    const { app } = makeGuardedApp({ rateLimitPerMinute: 1 });
    await postJira(app, 'delivery-1');

    const response = await postJira(app, 'delivery-2');

    expect(response.status).toBe(429);
  });

  it('should answer 401 when the signed timestamp is older than the maximum age', async () => {
    const { app, inboundSubmit } = makeGuardedApp({ maxAgeSeconds: 60 });
    const twoMinutesAgo = String(NOW / 1000 - 120);

    const response = await request(app).post('/sources/incident-io').set('webhook-timestamp', twoMinutesAgo).send('{}');

    expect(response.status).toBe(401);
    expect(inboundSubmit).not.toHaveBeenCalled();
  });

  it('should accept a delivery when its signed timestamp is inside the maximum age', async () => {
    const { app } = makeGuardedApp({ maxAgeSeconds: 60 });
    const tenSecondsAgo = String(NOW / 1000 - 10);

    const response = await request(app).post('/sources/incident-io').set('webhook-timestamp', tenSecondsAgo).send('{}');

    expect(response.status).toBe(202);
  });
});
