import type { RunEventInput } from '../../ports/run-event';

const AT = '2026-10-22T09:00:00.000Z';

/** A step.started event for run `run-1`; override the fields under test. */
export function makeMockRunEventInput(overrides: Partial<RunEventInput> = {}): RunEventInput {
  return { type: 'step.started', runId: 'run-1', workflow: 'ticket-to-pr', step: 'triage', timestamp: AT, payload: {}, ...overrides };
}
