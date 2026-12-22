import { describe, expect, it } from 'vitest';
import { SourceAuthError, SourcePayloadError } from '../../ports/source';
import { createGenericJsonSource, GENERIC_JSON_SIGNATURE_HEADER } from './generic-json';
import { makeMockHexSignedRequest, makeMockInboundRequest, MOCK_NOW } from './__mocks__/makeMockInboundRequest.mock';

const source = createGenericJsonSource({ secret: 'test-source-signing-secret', now: () => MOCK_NOW });

const DEFECT = { version: 1, id: 'chk-7', kind: 'defect', title: 'Timeout after 3012ms', severity: 'high', service: 'basket', environment: 'production', labels: ['checkout'] };

function signed(body: unknown) {
  return makeMockHexSignedRequest(body, GENERIC_JSON_SIGNATURE_HEADER, 'sha256=');
}

describe('generic-json source', () => {
  it('should map a signed single event to a neutral work event when the body is valid', async () => {
    const [event] = await source.handleWebhook(signed(DEFECT));

    expect(event).toMatchObject({
      id: 'generic-json:chk-7',
      kind: 'defect',
      source: 'generic-json',
      receivedAt: '2026-10-22T09:00:00.000Z',
      title: 'Timeout after 3012ms',
      body: '',
      severity: 'high',
      service: 'basket',
      environment: 'production',
      labels: ['checkout'],
      correlationId: 'generic-json:chk-7',
      hops: 0,
      revision: 0,
    });
  });

  it('should give the same fingerprint when two titles differ only in their numbers', async () => {
    const [first] = await source.handleWebhook(signed(DEFECT));
    const [second] = await source.handleWebhook(signed({ ...DEFECT, id: 'chk-8', title: 'Timeout after 2990ms' }));

    expect(second?.fingerprint).toBe(first?.fingerprint);
  });

  it('should prefix the sender fingerprint when one is supplied', async () => {
    const [event] = await source.handleWebhook(signed({ ...DEFECT, fingerprint: 'basket-timeout' }));

    expect(event?.fingerprint).toBe('generic-json:basket-timeout');
  });

  it('should accept a batch when the body wraps events in an events array', async () => {
    const events = await source.handleWebhook(signed({ events: [DEFECT, { ...DEFECT, id: 'chk-9' }] }));

    expect(events.map((event) => event.id)).toEqual(['generic-json:chk-7', 'generic-json:chk-9']);
  });

  it('should throw SourceAuthError when the signature header is missing', async () => {
    await expect(source.handleWebhook(makeMockInboundRequest({ rawBody: Buffer.from(JSON.stringify(DEFECT)) }))).rejects.toBeInstanceOf(SourceAuthError);
  });

  it('should throw SourceAuthError when the body was changed after signing', async () => {
    const request = signed(DEFECT);

    await expect(source.handleWebhook({ ...request, rawBody: Buffer.from(JSON.stringify({ ...DEFECT, title: 'changed' })) })).rejects.toThrow('x-factory-signature-256 does not match');
  });

  it('should name the misspelt field when an unknown key is sent', async () => {
    await expect(source.handleWebhook(signed({ ...DEFECT, severty: 'high' }))).rejects.toThrow(/severty/);
  });

  it('should throw SourcePayloadError when the version is not 1', async () => {
    await expect(source.handleWebhook(signed({ ...DEFECT, version: 2 }))).rejects.toBeInstanceOf(SourcePayloadError);
  });

  it('should refuse a link when its scheme is not http or https', async () => {
    await expect(source.handleWebhook(signed({ ...DEFECT, links: [{ rel: 'evidence', url: 'javascript:alert(1)' }] }))).rejects.toThrow(/links/);
  });
});
