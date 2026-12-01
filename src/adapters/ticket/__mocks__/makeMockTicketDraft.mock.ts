import type { TicketDraft } from '../../../ports/ticket';

/** A complete, invented draft; override only what a test asserts. */
export function makeMockTicketDraft(overrides: Partial<TicketDraft> = {}): TicketDraft {
  return {
    project: 'sample-org/shop',
    title: 'Fix the voucher total',
    body: 'The basket total ignores the voucher.',
    type: 'Bug',
    labels: ['checkout'],
    correlationId: 'generic-json:chk-7',
    ...overrides,
  };
}
