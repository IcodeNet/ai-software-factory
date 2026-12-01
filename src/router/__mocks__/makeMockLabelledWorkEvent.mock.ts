import type { LabelledWorkEvent } from '../../ports/source';

/** A generic-json defect with invented content and complete defaults. */
export function makeMockLabelledWorkEvent(overrides: Partial<LabelledWorkEvent> = {}): LabelledWorkEvent {
  return {
    id: 'generic-json:chk-7',
    kind: 'defect',
    source: 'generic-json',
    receivedAt: '2026-10-22T09:00:00.000Z',
    title: 'Basket total ignores the voucher',
    body: 'Steps to reproduce: apply SAMPLE10.',
    severity: 'high',
    links: [],
    environment: 'production',
    service: 'basket',
    fingerprint: 'generic-json:basket-voucher',
    correlationId: 'generic-json:chk-7',
    hops: 0,
    revision: 0,
    labels: ['checkout'],
    raw: { id: 'chk-7' },
    ...overrides,
  };
}
