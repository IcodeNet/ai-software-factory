import { describe, expect, it } from 'vitest';
import type { RunEventInput } from '../ports/run-event';
import { scoringFor, withScoringSink } from './sink';

const RUN = { runId: 'ticket-to-pr:ACME-1:a1', workflow: 'ticket-to-pr' };
const STARTED: RunEventInput = { ...RUN, type: 'run.started' };
const VERIFY_STARTED: RunEventInput = { ...RUN, type: 'step.started', step: 'verify', payload: { attempt: 1, maxAttempts: 2 } };
const FINISHED: RunEventInput = { ...RUN, type: 'run.finished', outcome: 'succeeded', payload: { cost: { amount: 0 } } };
const EVENTS: RunEventInput[] = [STARTED, VERIFY_STARTED, { ...RUN, type: 'step.finished', step: 'verify', payload: { attempt: 1 } }, FINISHED];

function collect(): { sink: { emit(event: RunEventInput): void }; seen: RunEventInput[] } {
  const seen: RunEventInput[] = [];
  return { sink: { emit: (event) => seen.push(event) }, seen };
}

describe('withScoringSink', () => {
  it('should add the scores to run.finished and pass every event on when the run is sampled', () => {
    const { sink, seen } = collect();
    const scoring = withScoringSink(sink, { enabled: ['verify-first-try'], sampleRate: 1, threshold: 0.5, random: () => 0 });

    EVENTS.forEach((event) => scoring.emit(event));

    expect([seen.length, seen[3]?.payload]).toEqual([4, { cost: { amount: 0 }, scores: [{ id: 'verify-first-try', label: 'pass', score: 1, reason: 'verify passed on attempt 1' }] }]);
  });

  it('should leave run.finished unchanged when the run is not sampled', () => {
    const { sink, seen } = collect();
    const scoring = withScoringSink(sink, { enabled: ['verify-first-try'], sampleRate: 0.25, threshold: 0.5, random: () => 0.5 });

    EVENTS.forEach((event) => scoring.emit(event));

    expect(seen[3]).toEqual(FINISHED);
  });

  it('should not grade a run that paused at a gate when it later emits run.finished', () => {
    const { sink, seen } = collect();
    const scoring = withScoringSink(sink, { enabled: ['verify-first-try'], sampleRate: 1, threshold: 0.5, random: () => 0 });

    [STARTED, VERIFY_STARTED, { ...RUN, type: 'gate.waiting', step: 'verify', payload: {} } satisfies RunEventInput, FINISHED].forEach((event) => scoring.emit(event));

    expect(seen[3]).toEqual(FINISHED);
  });

  it('should drop the oldest open run ungraded when a new run starts and the cap is reached', () => {
    const { sink, seen } = collect();
    const scoring = withScoringSink(sink, { enabled: ['verify-first-try'], sampleRate: 1, threshold: 0.5, random: () => 0, maxOpenRuns: 1 });

    [STARTED, VERIFY_STARTED, { runId: 'ticket-to-pr:ACME-2:a1', workflow: 'ticket-to-pr', type: 'run.started' } satisfies RunEventInput, { ...RUN, type: 'step.finished', step: 'verify', payload: { attempt: 1 } } satisfies RunEventInput, FINISHED].forEach((event) => scoring.emit(event));

    expect(seen[4]).toEqual(FINISHED);
  });
});

describe('scoringFor', () => {
  it('should return the sink unchanged when no scorer is enabled', () => {
    const { sink } = collect();

    expect(scoringFor({ SCORERS_ENABLED: [], SCORERS_SAMPLE_RATE: 1, SCORERS_THRESHOLD: 0.5 })(sink)).toBe(sink);
  });
});
