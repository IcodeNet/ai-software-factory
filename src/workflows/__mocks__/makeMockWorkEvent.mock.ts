import type { WorkEvent } from '../../ports/work-event';

/** A ticket event with invented content and complete defaults. */
export function makeMockWorkEvent(overrides: Partial<WorkEvent> = {}): WorkEvent {
  return {
    id: 'PROJ-1',
    kind: 'ticket',
    source: 'work-item',
    receivedAt: '2026-10-22T09:00:00.000Z',
    title: 'Add greet helper',
    body: 'Implement a greet() function in src/greet.ts',
    links: [],
    fingerprint: 'work-item:PROJ-1',
    correlationId: 'PROJ-1',
    hops: 0,
    revision: 0,
    raw: { id: 'PROJ-1' },
    ...overrides,
  };
}
