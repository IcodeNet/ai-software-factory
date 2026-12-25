import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import { createSlackSource, createSlackThreadReply, slackThreadRefOf } from './slack';
import { makeMockInboundRequest, makeMockSlackMention, makeMockSlackSignedRequest, MOCK_NOW } from './__mocks__/makeMockInboundRequest.mock';

const source = createSlackSource({ secret: 'test-source-signing-secret', workspaces: ['T0ACME001'], logger: makeMockLogger(), now: () => MOCK_NOW });

function fakeFetch(answer: unknown, status = 200) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status });
  };
  return { calls, fetchImpl };
}

describe('slack source', () => {
  it('should map a mention to a ticket with the mention removed when the signature is valid', async () => {
    const [event] = await source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention()));

    expect(event).toMatchObject({
      id: 'slack:Ev0SAMPLE0001',
      kind: 'ticket',
      title: 'Add a greet helper',
      body: 'Add a greet helper\nIt should say hello.',
      links: [{ rel: 'origin', url: 'https://slack.com/archives/C0WIDGETS1/p1792659500000100' }],
      correlationId: 'slack:C0WIDGETS1:1792659500.000100',
      labels: ['channel:C0WIDGETS1'],
    });
  });

  it('should keep the thread the mention was posted in when it has a thread_ts', async () => {
    const [event] = await source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention({ thread_ts: '1792659000.000200' })));

    expect(event?.links).toEqual([{ rel: 'origin', url: 'https://slack.com/archives/C0WIDGETS1/p1792659000000200' }]);
  });

  it('should throw SourceAuthError when the signature was made with another secret', async () => {
    const request = makeMockSlackSignedRequest(makeMockSlackMention(), undefined, 'another-signing-secret-0001');

    await expect(source.handleWebhook(request)).rejects.toThrow('X-Slack-Signature does not match');
  });

  it('should throw SourceAuthError when the timestamp is more than five minutes old', async () => {
    await expect(source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention(), '1792659200'))).rejects.toThrow('outside the tolerance window');
  });

  it('should throw SourceAuthError when the signature headers are missing', async () => {
    await expect(source.handleWebhook(makeMockInboundRequest({ rawBody: Buffer.from('{}') }))).rejects.toThrow('missing X-Slack-Request-Timestamp');
  });

  it('should throw SourceAuthError when a signed body is replayed with a new timestamp', async () => {
    const signed = makeMockSlackSignedRequest(makeMockSlackMention());
    const replayed = { ...signed, headers: { ...signed.headers, 'x-slack-request-timestamp': '1792659601' } };

    await expect(source.handleWebhook(replayed)).rejects.toThrow('X-Slack-Signature does not match');
  });

  it('should answer the challenge when the request is a signed url_verification', async () => {
    expect(await source.handshake?.(makeMockSlackSignedRequest({ type: 'url_verification', token: 'unused', challenge: 'sample-challenge-1' }))).toEqual({ challenge: 'sample-challenge-1' });
  });

  it('should refuse the url_verification when it is not signed', async () => {
    await expect(source.handshake?.(makeMockInboundRequest({ rawBody: Buffer.from('{"type":"url_verification","challenge":"x"}') }))).rejects.toThrow('missing X-Slack-Request-Timestamp');
  });

  it('should not treat an event callback as a handshake when the type is event_callback', async () => {
    expect(await source.handshake?.(makeMockSlackSignedRequest(makeMockSlackMention()))).toBeUndefined();
  });

  it('should ignore the mention when it comes from the app own user', async () => {
    expect(await source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention({ user: 'U0BOT0001' })))).toEqual([]);
  });

  it('should ignore the mention when a bot posted it', async () => {
    expect(await source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention({ bot_id: 'B0OTHER01' })))).toEqual([]);
  });

  it('should ignore the mention when it holds no words besides the mention', async () => {
    expect(await source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention({ text: '<@U0BOT0001>' })))).toEqual([]);
  });

  it('should ignore the mention and log the workspace when it comes from a workspace not on the list', async () => {
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const guarded = createSlackSource({ secret: 'test-source-signing-secret', workspaces: ['T0ACME001'], logger, now: () => MOCK_NOW });

    expect(await guarded.handleWebhook(makeMockSlackSignedRequest({ ...makeMockSlackMention(), team_id: 'TOTHER' }))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ teamId: 'TOTHER' }), 'chat event ignored: the workspace is not in CHAT_ALLOWED_WORKSPACES');
  });

  it('should throw SourcePayloadError when a mention callback has no event_id', async () => {
    await expect(source.handleWebhook(makeMockSlackSignedRequest({ ...makeMockSlackMention(), event_id: undefined }))).rejects.toThrow('could not read the payload');
  });

  it('should throw SourcePayloadError when a mention callback has a badly shaped team_id', async () => {
    await expect(source.handleWebhook(makeMockSlackSignedRequest({ ...makeMockSlackMention(), team_id: 'not a team' }))).rejects.toThrow('could not read the payload');
  });

  it('should ignore a signed envelope of a type it does not handle', async () => {
    expect(await source.handleWebhook(makeMockSlackSignedRequest({ type: 'app_rate_limited', team_id: 'T0ACME001' }))).toEqual([]);
  });

  it('should keep mentions of people and remove only the app own bot user', async () => {
    const [event] = await source.handleWebhook(makeMockSlackSignedRequest(makeMockSlackMention({ text: '<@U0BOT0001> Ask <@U0PERSON02> to review' })));

    expect(event?.body).toBe('Ask <@U0PERSON02> to review');
  });

  it('should start work when the sender is an authorized user that is not a bot', async () => {
    const callback = { ...makeMockSlackMention(), authorizations: [{ user_id: 'U0BOT0001', is_bot: true }, { user_id: 'U0PERSON01', is_bot: false }] };

    expect(await source.handleWebhook(makeMockSlackSignedRequest(callback))).toHaveLength(1);
  });

  it('should read the event_id as the delivery id when the body carries one', () => {
    expect(source.deliveryId?.(makeMockSlackSignedRequest(makeMockSlackMention()))).toBe('Ev0SAMPLE0001');
  });
});

describe('slackThreadRefOf', () => {
  it('should give channel and thread when the link is the one the source made', () => {
    expect(slackThreadRefOf({ kind: 'ticket', source: 'slack', links: [{ rel: 'origin', url: 'https://slack.com/archives/C0WIDGETS1/p1792659500000100' }] })).toBe('C0WIDGETS1/1792659500.000100');
  });

  it('should give nothing when the link points at another host', () => {
    expect(slackThreadRefOf({ kind: 'ticket', source: 'slack', links: [{ rel: 'origin', url: 'https://slack.com.evil.example/archives/C0WIDGETS1/p1792659500000100' }] })).toBeUndefined();
  });

  it('should give nothing when the event came from another source', () => {
    expect(slackThreadRefOf({ kind: 'ticket', source: 'generic-json', links: [{ rel: 'origin', url: 'https://slack.com/archives/C0WIDGETS1/p1792659500000100' }] })).toBeUndefined();
  });
});

describe('createSlackThreadReply', () => {
  it('should post escaped text in the thread to the fixed address when the ref is valid', async () => {
    const { calls, fetchImpl } = fakeFetch({ ok: true, ts: '1792659700.000300' });
    const reply = createSlackThreadReply({ token: 'test-chat-reply-token', fetchImpl });

    expect(await reply.comment('C0WIDGETS1/1792659500.000100', 'Result: <!channel> & done')).toEqual({ commentId: '1792659700.000300' });
    expect(calls[0]?.url).toBe('https://slack.com/api/chat.postMessage');
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ channel: 'C0WIDGETS1', thread_ts: '1792659500.000100', text: 'Result: &lt;!channel&gt; &amp; done', unfurl_links: false, unfurl_media: false });
  });

  it('should send nothing when the ref is not a channel and thread', async () => {
    const { calls, fetchImpl } = fakeFetch({ ok: true });
    const reply = createSlackThreadReply({ token: 'test-chat-reply-token', fetchImpl });

    await expect(reply.comment('https://evil.example/hook', 'x')).rejects.toThrow('not a thread this source made');
    expect(calls).toEqual([]);
  });

  it('should throw with the error code when the answer is not ok', async () => {
    const { fetchImpl } = fakeFetch({ ok: false, error: 'channel_not_found' });
    const reply = createSlackThreadReply({ token: 'test-chat-reply-token', fetchImpl });

    await expect(reply.comment('C0WIDGETS1/1792659500.000100', 'x')).rejects.toThrow('chat.postMessage refused: channel_not_found');
  });
});
