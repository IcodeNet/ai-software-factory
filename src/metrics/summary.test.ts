import { describe, expect, it } from 'vitest';
import { makeMockWindowJob } from './__mocks__/makeMockWindowJob.mock';
import { makeMockRunCostRow } from './__mocks__/makeMockRunCostRow.mock';
import { makeMockRunEvent } from './__mocks__/makeMockRunEvent.mock';
import { AUTONOMY_REASON, median, summariseMetrics, type MetricsInput } from './summary';

const WINDOW = { from: new Date('2026-11-03T00:00:00.000Z'), to: new Date('2026-12-03T00:00:00.000Z'), days: 30 };
const EMPTY: MetricsInput = { ...WINDOW, jobs: [], events: [], eventsTruncated: false, costs: [] };

const SHIPPED = makeMockWindowJob();
const PUSHED = makeMockWindowJob({ id: 'job-2', key: 'ACME-2', updatedAt: '2026-11-20T10:00:00.000Z', result: 'branch ai-factory/acme-2 pushed (no pull request provider)' });
const HELD = makeMockWindowJob({ id: 'job-3', key: 'ACME-3', state: 'quarantined', updatedAt: '2026-11-20T09:10:00.000Z', result: 'held (BASELINE_RED): red; kept on quarantine/acme-3' });
const NO_CHANGE = makeMockWindowJob({ id: 'job-4', key: 'ACME-4', updatedAt: '2026-11-20T09:20:00.000Z', result: 'no changes were needed' });
const RUNNING = makeMockWindowJob({ id: 'job-5', key: 'ACME-5', state: 'running', result: undefined });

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

    expect(summary.jobs).toEqual({ counts: { queued: 0, running: 1, done: 3, failed: 0, quarantined: 1 }, finished: 4, finishedTickets: 4 });
  });

  it('should count only a pull request or a pushed branch as delivered when finished jobs are mixed', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, PUSHED, HELD, NO_CHANGE, RUNNING] });

    expect(summary.delivered).toEqual({ count: 2, share: 0.5 });
    expect(summary.quarantined).toBe(1);
  });

  it('should leave a defect out of the delivered share and cycle time when it finished beside tickets', () => {
    const defect = makeMockWindowJob({ id: 'job-6', key: 'BUG-1', ticket: false, updatedAt: '2026-11-21T09:00:00.000Z', result: 'pull request https://example.test/acme/widgets/pull/9' });

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, HELD, defect] });

    expect([summary.jobs?.finished, summary.jobs?.finishedTickets, summary.delivered, summary.cycleTime.medianMinutes]).toEqual([3, 2, { count: 1, share: 0.5 }, 20]);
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
    expect(summary.reasons['delivered.share']).toBe('no finished tickets in the window');
  });

  it('should give the median tries and the healed share when runs finished', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN, ...CLEAN_RUN, ...WAITING_RUN] });

    expect(summary.attempts).toEqual({ finishedRuns: 2, median: 1.5, repairedShare: 0.5 });
  });

  it('should give per-step median minutes when runs have step events', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN, ...CLEAN_RUN] });

    expect(summary.cycleTime.stepMedianMinutes).toEqual({ verify: 6 });
  });

  it('should count a run as held at a gate when its last event is a gate wait', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN, ...WAITING_RUN] });

    expect(summary.heldAtGate).toBe(1);
  });

  it('should leave out the oldest run and flag every run figure as partial when the event read was cut short', () => {
    const summary = summariseMetrics({ ...EMPTY, events: [...HEALED_RUN.slice(2), ...CLEAN_RUN], eventsTruncated: true });

    expect(summary.attempts).toEqual({ finishedRuns: 1, median: 1, repairedShare: 0 });
    expect(summary.partial).toBe(true);
    expect([summary.reasons.attempts, summary.reasons.heldAtGate, summary.reasons['cycleTime.stepMedianMinutes']]).toEqual([
      'only the newest 100000 run events were read, so run figures cover the most recent runs only',
      'only the newest 100000 run events were read, so run figures cover the most recent runs only',
      'only the newest 100000 run events were read, so run figures cover the most recent runs only',
    ]);
  });

  it('should say jobs and runs cover only the kept days when the window is longer than retention', () => {
    const summary = summariseMetrics({ ...EMPTY, days: 90, retention: { jobsDays: 30, eventsDays: 14 } });

    expect([summary.coverage, summary.partial]).toEqual([{ jobsDays: 30, runsDays: 14, costDays: 90 }, true]);
    expect(summary.reasons['coverage.jobsDays']).toBe('finished jobs are kept 30 days (JOB_LEDGER_RETENTION_DAYS), so job figures cover only the last 30 days');
    expect(summary.reasons['coverage.runsDays']).toBe('run events are kept 14 days (EVENTS_RETENTION_DAYS), so run figures cover only the last 14 days');
  });

  it('should cover the whole window and not be partial when retention is as long as the window', () => {
    const summary = summariseMetrics({ ...EMPTY, retention: { jobsDays: 30, eventsDays: 30 } });

    expect([summary.coverage, summary.partial]).toEqual([{ jobsDays: 30, runsDays: 30, costDays: 30 }, false]);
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

  it('should leave autonomy null with the merge-data reason when any summary is made', () => {
    const summary = summariseMetrics(EMPTY);

    expect(summary.autonomy).toBeNull();
    expect(summary.reasons.autonomy).toBe(AUTONOMY_REASON);
  });

  it('should echo the window when a summary is made', () => {
    expect(summariseMetrics(EMPTY).window).toEqual({ from: '2026-11-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z', days: 30 });
  });
});
