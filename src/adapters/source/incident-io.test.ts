import { describe, expect, it } from 'vitest';
import { createIncidentIoSource } from './incident-io';
import { INCIDENT_CREATED, INCIDENT_PRIVATE_CREATED } from './__fixtures__/vendor-payloads';
import { makeMockSvixSignedRequest, MOCK_NOW, MOCK_SVIX_SECRET } from './__mocks__/makeMockInboundRequest.mock';

const now = () => MOCK_NOW;

describe('incident-io source', () => {
  const source = createIncidentIoSource({ secret: MOCK_SVIX_SECRET, now });

  it('should map a created public incident to an alert with labels when the signature is valid', async () => {
    const [event] = await source.handleWebhook(makeMockSvixSignedRequest(INCIDENT_CREATED));

    expect(event).toMatchObject({
      kind: 'alert',
      source: 'incident-io',
      title: 'INC-7: Checkout latency is high',
      body: 'p95 above 2s since 08:40.',
      fingerprint: 'incident-io:01SAMPLEINCIDENT0000000001',
      labels: ['mode:standard', 'status:live', 'severity:major'],
    });
  });

  it('should ignore a private incident when the payload carries only an id', async () => {
    expect(await source.handleWebhook(makeMockSvixSignedRequest(INCIDENT_PRIVATE_CREATED))).toEqual([]);
  });

  it('should throw SourceAuthError when the timestamp is older than the tolerance', async () => {
    await expect(source.handleWebhook(makeMockSvixSignedRequest(INCIDENT_CREATED, '1792659000'))).rejects.toThrow('outside the tolerance window');
  });

  it('should throw SourceAuthError when the signature was made with another secret', async () => {
    const request = makeMockSvixSignedRequest(INCIDENT_CREATED, undefined, `whsec_${Buffer.from('another-key').toString('base64')}`);

    await expect(source.handleWebhook(request)).rejects.toThrow('webhook-signature does not match');
  });
});
