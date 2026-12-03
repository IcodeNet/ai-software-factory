import type { RunEvent } from '../../ports/run-event';

/** A stored step.started event for the run of job ACME-1; override the fields under test. */
export function makeMockRunEvent(overrides: Partial<RunEvent> = {}): RunEvent {
  return { seq: 1, id: 'evt-1', type: 'step.started', runId: 'ticket-to-pr:ACME-1:a1', workflow: 'ticket-to-pr', step: 'verify', timestamp: '2026-11-20T09:01:00.000Z', payload: { attempt: 1 }, ...overrides };
}
