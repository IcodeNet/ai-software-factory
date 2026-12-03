import { describe, expect, it } from 'vitest';
import { makeMockJobSummary } from './__mocks__/makeMockJobSummary.mock';
import { makeMockRunCostRow } from './__mocks__/makeMockRunCostRow.mock';
import { makeMockRunEvent } from './__mocks__/makeMockRunEvent.mock';
import { AUTONOMY_REASON, median, summariseMetrics, type MetricsInput } from './summary';

const WINDOW = { from: new Date('2026-11-03T00:00:00.000Z'), to: new Date('2026-12-03T00:00:00.000Z'), days: 30 };
const EMPTY: MetricsInput = { ...WINDOW, jobs: [], events: [], eventsTruncated: false, costs: [] };

const SHIPPED = makeMockJobSummary();
const PUSHED = makeMockJobSummary({ id: 'job-2', key: 'ACME-2', updatedAt: '2026-11-20T10:00:00.000Z', result: 'branch ai-factory/acme-2 pushed (no pull request provider)' });
const HELD = makeMockJobSummary({ id: 'job-3', key: 'ACME-3', state: 'quarantined', updatedAt: '2026-11-20T09:10:00.000Z', result: 'held (BASELINE_RED): red; kept on quarantine/acme-3' });
const NO_CHANGE = makeMockJobSummary({ id: 'job-4', key: 'ACME-4', updatedAt: '2026-11-20T09:20:00.000Z', result: 'no changes were needed' });
const RUNNING = makeMockJobSummary({ id: 'job-5', key: 'ACME-5', state: 'running', result: undefined });

/** Run of ACME-1: verify failed once, then passed on try 2. */
const HEALED_RUN = [
  makeMockRunEvent({ seq: 1, timestamp: '2026-11-20T09:01:00.000Z' }),
  makeMockRunEvent({ seq: 2, type: 'step.failed', timestamp: '2026-11-20T09:05:00.000Z' }),
  makeMockRunEvent({ seq: 3, payload: { attempt: 2 }, timestamp: '2026-11-20T09:06:00.000Z' }),
  makeMockRunEvent({ seq: 4, type: 'step.finished', payload: { attempt: 2 }, timestamp: '2026-11-20T09:11:00.000Z' }),
  makeMockRunEvent({ seq: 5, type: 'run.finished', step: undefined, outcome: 'succeeded', payload: {}, timestamp: '2026-11-20T09:12:00.000Z' }),
];
/** Run of ACME-2: verify passed on the first try. */
const CLEAN_RUN = [
  makeMockRunEvent({ seq: 6, runId: 'ticket-to-pr:ACME-2:b2', timestamp: '2026-11-20T09:01:00.000Z' }),
  makeMockRunEvent({ seq: 7, runId: 'ticket-to-pr:ACME-2:b2', type: 'step.finished', timestamp: '2026-11-20T09:03:00.000Z' }),
  makeMockRunEvent({ seq: 8, runId: 'ticket-to-pr:ACME-2:b2', type: 'run.finished', step: undefined, outcome: 'succeeded', payload: {}, timestamp: '2026-11-20T09:04:00.000Z' }),
];
const WAITING_RUN = [makeMockRunEvent({ seq: 9, runId: 'ticket-to-pr:ACME-5:c3', type: 'gate.waiting', step: 'approve', payload: {} })];

describe('median', () => {
  it('should give the middle value when the count is odd', () => {
    expect(median([3, 1, 2])).toBe(2);
  });

  it('should give the mean of the two middle values when the count is even', () => {
    expect(median([0.1, 0.2])).toBe(0.15);
  });

  it('should give null when there are no values', () => {
    expect(median([])).toBeNull();
  });
});

describe('summariseMetrics', () => {
  it('should count jobs by state and finished jobs when the ledger has jobs', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, PUSHED, HELD, NO_CHANGE, RUNNING] });

    expect(summary.jobs).toEqual({ counts: { queued: 0, running: 1, done: 3, failed: 0, quarantined: 1 }, finished: 4 });
  });

  it('should count only a pull request or a pushed branch as delivered when finished jobs are mixed', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, PUSHED, HELD, NO_CHANGE, RUNNING] });

    expect(summary.delivered).toEqual({ count: 2, share: 0.5 });
    expect(summary.quarantined).toBe(1);
  });

  it('should give the median minutes from accepted to finished when jobs finished', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, PUSHED, HELD, NO_CHANGE, RUNNING] });

    expect(summary.cycleTime.medianMinutes).toBe(25);
  });

  it('should give null figures with a reason when the job ledger is off', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: undefined });

    expect(summary.jobs).toBeNull();
    expect(summary.delivered).toBeNull();
    expect(summary.cycleTime.medianMinutes).toBeNull();
    expect(summary.reasons.delivered).toBe('the job ledger is off (JOB_LEDGER_ENABLED)');
  });

  it('should give a null share with a reason when nothing finished', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: [RUNNING] });

    expect(summary.delivered).toEqual({ count: 0, share: null });
    expect(summary.reasons['delivered.share']).toBe('no finished jobs in the window');
  });

  it('should give the median tries and the healed share when runs finished', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN, ...CLEAN_RUN, ...WAITING_RUN] });

    expect(summary.attempts).toEqual({ finishedRuns: 2, median: 1.5, healedShare: 0.5 });
  });

  it('should give per-step median minutes from the run events', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN, ...CLEAN_RUN] });

    expect(summary.cycleTime.stepMedianMinutes).toEqual({ verify: 6 });
  });

  it('should count runs whose last event is a gate wait as held at a gate', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN, ...WAITING_RUN] });

    expect(summary.heldAtGate).toBe(1);
  });

  it('should say run figures are partial when the event read was cut short', () => {
    const summary = summariseMetrics({ ...EMPTY, eventsTruncated: true });

    expect(summary.reasons.attempts).toBe('only the first 100000 run events were read, so run figures are partial');
  });

  it('should give total, medians and estimated share when runs were priced', () => {
    const costs = [
      makeMockRunCostRow(),
      makeMockRunCostRow({ runId: 'review:ACME-1:a2', amount: 0.25 }),
      makeMockRunCostRow({ runId: 'ticket-to-pr:ACME-2:b2', amount: 0.1, status: 'estimated' }),
      makeMockRunCostRow({ runId: 'ticket-to-pr:ACME-3:c1', amount: 0.2 }),
    ];

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, PUSHED, HELD], costs });

    expect(summary.cost).toEqual({ currency: 'USD', total: 1.05, runs: 4, medianPerRun: 0.225, medianPerDeliveredChange: 0.425, estimatedShare: 0.25 });
  });

  it('should give null cost with a reason when cost tracking is off', () => {
    const summary = summariseMetrics({ ...EMPTY, costs: undefined });

    expect(summary.cost).toBeNull();
    expect(summary.reasons.cost).toBe('cost tracking is off (COST_PRICING_PATH)');
  });

  it('should give null cost with a reason when runs were priced in two currencies', () => {
    const summary = summariseMetrics({ ...EMPTY, costs: [makeMockRunCostRow(), makeMockRunCostRow({ runId: 'ticket-to-pr:ACME-2:b2', currency: 'EUR' })] });

    expect(summary.cost).toBeNull();
    expect(summary.reasons.cost).toBe('runs in the window were priced in more than one currency');
  });

  it('should leave autonomy null with the merge-data reason in every summary', () => {
    const summary = summariseMetrics(EMPTY);

    expect(summary.autonomy).toBeNull();
    expect(summary.reasons.autonomy).toBe(AUTONOMY_REASON);
  });

  it('should echo the window when a summary is made', () => {
    expect(summariseMetrics(EMPTY).window).toEqual({ from: '2026-11-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z', days: 30 });
  });
});
