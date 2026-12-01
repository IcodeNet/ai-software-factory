import { describe, expect, it } from 'vitest';
import { SourceAuthError } from '../../ports/source';
import { createSentrySource } from './sentry';
import { SENTRY_EVENT_ALERT } from './__fixtures__/vendor-payloads';
import { makeMockHexSignedRequest, MOCK_NOW, MOCK_SOURCE_SECRET } from './__mocks__/makeMockInboundRequest.mock';

const now = () => MOCK_NOW;

describe('sentry source', () => {
  const source = createSentrySource({ secret: MOCK_SOURCE_SECRET, now });

  it('should map a triggered event alert to a high defect keyed by issue when signed', async () => {
    const [event] = await source.handleWebhook(makeMockHexSignedRequest(SENTRY_EVENT_ALERT, 'sentry-hook-signature', '', { 'sentry-hook-resource': 'event_alert' }));

    expect(event).toMatchObject({
      kind: 'defect',
      source: 'sentry',
      severity: 'high',
      environment: 'production',
      title: 'TypeError: total is undefined',
      body: 'Culprit: basket/summary.ts\nAlert rule: Basket errors',
      fingerprint: 'sentry:issue:1000001',
      labels: ['level:error'],
    });
  });

  it('should ignore a resource when it is not an event alert', async () => {
    expect(await source.handleWebhook(makeMockHexSignedRequest(SENTRY_EVENT_ALERT, 'sentry-hook-signature', '', { 'sentry-hook-resource': 'installation' }))).toEqual([]);
  });

  it('should throw SourceAuthError when the signature header is absent', async () => {
    await expect(source.handleWebhook({ headers: { 'sentry-hook-resource': 'event_alert' }, rawBody: Buffer.from('{}'), path: '/' })).rejects.toBeInstanceOf(SourceAuthError);
  });
});
