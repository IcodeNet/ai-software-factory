import { describe, expect, it } from 'vitest';
import { makeMockWindowJob } from './__mocks__/makeMockWindowJob.mock';
import { makeMockRunCostRow } from './__mocks__/makeMockRunCostRow.mock';
import { makeMockRunEvent } from './__mocks__/makeMockRunEvent.mock';
import { median, p90, STEERS_REASON, summariseMetrics, type MetricsInput } from './summary';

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

describe('p90', () => {
  it('should give the value nine in ten are at or below when there are ten values', () => {
    expect(p90([10, 1, 2, 3, 4, 5, 6, 7, 8, 9])).toBe(9);
  });

  it('should give null when there are no values', () => {
    expect(p90([])).toBeNull();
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

  it('should count the job as finished but leave the ticket out of the finished tickets and the delivered share when its plan waits at a gate', () => {
    const awaiting = makeMockWindowJob({ id: 'job-7', key: 'ACME-7', updatedAt: '2026-11-21T09:00:00.000Z', result: 'waiting for a person to review the plan at gate ticket-to-pr:ACME-7:abcd1234' });

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, HELD, awaiting] });

    expect([summary.jobs?.finished, summary.jobs?.finishedTickets, summary.delivered, summary.autonomy?.finished]).toEqual([3, 2, { count: 1, share: 0.5 }, 2]);
  });

  it('should leave a ticket out of the finished tickets while its confirmed plan is being resumed', () => {
    const resuming = makeMockWindowJob({ id: 'job-8', key: 'ACME-8', updatedAt: '2026-11-21T09:00:00.000Z', result: 'plan approved at gate ticket-to-pr:ACME-8:abcd1234; the run is going on as job plan-resume:ticket-to-pr:ACME-8:abcd1234' });

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, HELD, resuming] });

    expect([summary.jobs?.finishedTickets, summary.autonomy?.finished]).toEqual([2, 2]);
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
    expect(summary.cycleTime.steps).toEqual([{ workflow: 'ticket-to-pr', step: 'verify', medianMinutes: 6, p90Minutes: 10, runs: 2 }]);
  });

  it('should time a step name once per workflow when two workflows share it', () => {
    const defectTriage = [
      makeMockRunEvent({ runId: 'defect-responder:BUG-1:d1', workflow: 'defect-responder', step: 'triage' }),
      makeMockRunEvent({ runId: 'defect-responder:BUG-1:d1', workflow: 'defect-responder', step: 'triage', type: 'step.finished', timestamp: '2026-11-20T09:03:00.000Z' }),
    ];
    const ticketTriage = [
      makeMockRunEvent({ step: 'triage' }),
      makeMockRunEvent({ step: 'triage', type: 'step.finished', timestamp: '2026-11-20T09:05:00.000Z' }),
    ];

    const summary = summariseMetrics({ ...EMPTY, events: [...ticketTriage, ...defectTriage] });

    expect(summary.cycleTime.steps.map((row) => [row.workflow, row.step, row.medianMinutes])).toEqual([
      ['defect-responder', 'triage', 2],
      ['ticket-to-pr', 'triage', 4],
    ]);
    expect(summary.cycleTime.stepMedianMinutes).toEqual({ triage: 3 });
  });

  it('should say why the figures are partial and that hands-off may read high when events are kept fewer days than the window', () => {
    const summary = summariseMetrics({ ...EMPTY, days: 90, retention: { jobsDays: 90, eventsDays: 14 } });

    expect(summary.partialBecause).toEqual(['run events are kept 14 days (EVENTS_RETENTION_DAYS), so run figures cover only the last 14 days; gate waits before that are not seen, so the hands-off share may read high']);
  });

  it('should give no partial lines when every source covers the window', () => {
    expect(summariseMetrics(EMPTY).partialBecause).toEqual([]);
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

    expect(summary.cost).toMatchObject({ currency: 'USD', total: 1.05, runs: 4, medianPerRun: 0.225, medianPerDeliveredChange: 0.425, estimatedShare: 0.25 });
  });

  it('should list the costliest runs first with the title and pull request of their job when runs were priced', () => {
    const costs = [makeMockRunCostRow({ runId: 'ticket-to-pr:ACME-3:c1', amount: 0.2 }), makeMockRunCostRow(), makeMockRunCostRow({ runId: 'ticket-to-pr:GONE-1:d1', amount: 0.1 })];

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, HELD], costs });

    expect(summary.cost?.mostExpensive).toEqual([
      { runId: 'ticket-to-pr:ACME-1:a1', ticket: 'ACME-1', title: 'Add greet helper', amount: 0.5, link: 'https://example.test/acme/widgets/pull/7' },
      { runId: 'ticket-to-pr:ACME-3:c1', ticket: 'ACME-3', title: 'Add greet helper', amount: 0.2, link: null },
      { runId: 'ticket-to-pr:GONE-1:d1', ticket: 'GONE-1', title: null, amount: 0.1, link: null },
    ]);
  });

  it('should leave a run with no ticket out of the costliest list but count it in the total when the model step was priced', () => {
    const costs = [makeMockRunCostRow({ runId: 'factory-improve-5f0c2a9e', workflow: 'factory-improve', amount: 0.9 }), makeMockRunCostRow()];

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED], costs });

    expect({ total: summary.cost?.total, listed: summary.cost?.mostExpensive.map((run) => run.runId) }).toEqual({ total: 1.4, listed: ['ticket-to-pr:ACME-1:a1'] });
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

  it('should count a finished ticket as hands-off only when it delivered on its only row with no gate wait', () => {
    const resent = [makeMockWindowJob({ id: 'job-7', key: 'ACME-7', state: 'quarantined', result: 'held (VERIFY_FAILED): red' }), makeMockWindowJob({ id: 'job-8', key: 'ACME-7', createdAt: '2026-11-21T09:00:00.000Z' })];
    const resumed = makeMockWindowJob({ id: 'job-9', key: 'ACME-9', source: 'factory-resume' });
    const gated = makeMockWindowJob({ id: 'job-10', key: 'ACME-10' });
    const gateWait = makeMockRunEvent({ runId: 'ticket-to-pr:ACME-10:e1', type: 'gate.waiting', step: 'approve', payload: {} });

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, HELD, RUNNING, ...resent, resumed, gated], events: [gateWait] });

    expect(summary.autonomy).toEqual({ finished: 5, handsOff: 1, rate: 0.2 });
  });

  it('should count each kind of intervention when a summary is made', () => {
    const resumed = makeMockWindowJob({ id: 'job-9', key: 'ACME-3', source: 'factory-resume' });

    const resent = makeMockWindowJob({ id: 'job-11', key: 'ACME-1', createdAt: '2026-11-21T09:00:00.000Z' });

    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, HELD, resumed, resent], gatesAnswered: 2, steers: [{ key: 'ACME-3' }, { key: 'ACME-3' }] });

    expect(summary.interventions).toEqual({ gateDecisions: 2, steers: 2, quarantines: 1, resumes: 1, resends: 1 });
    expect(summary.reasons['interventions.steers']).toBeUndefined();
  });

  it('should not count a delivered ticket as hands-off when a person steered it', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: [SHIPPED, PUSHED], steers: [{ key: 'ACME-2' }] });

    expect(summary.autonomy).toEqual({ finished: 2, handsOff: 1, rate: 0.5 });
  });

  it('should give null steers with a reason when steering notes were not read', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: undefined });

    expect([summary.interventions.steers, summary.reasons['interventions.steers']]).toEqual([null, STEERS_REASON]);
  });

  it('should give null autonomy and interventions with a reason when the job ledger is off', () => {
    const summary = summariseMetrics({ ...EMPTY, jobs: undefined });

    expect([summary.autonomy, summary.interventions.resumes, summary.reasons.autonomy]).toEqual([null, null, 'the job ledger is off (JOB_LEDGER_ENABLED)']);
  });

  it('should echo the window when a summary is made', () => {
    expect(summariseMetrics(EMPTY).window).toEqual({ from: '2026-11-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z', days: 30 });
  });

  it('should give each scorer its pass rate when finished runs carry scores', () => {
    const graded = (seq: number, runId: string, label: string) => makeMockRunEvent({ seq, runId, type: 'run.finished', step: undefined, outcome: 'succeeded', payload: { scores: [{ id: 'verify-first-try', label, score: label === 'pass' ? 1 : 0, reason: 'verify passed on attempt 1' }] } });
    const summary = summariseMetrics({ ...EMPTY, events: [graded(1, 'ticket-to-pr:ACME-1:a1', 'pass'), graded(2, 'ticket-to-pr:ACME-2:b2', 'fail'), ...CLEAN_RUN.slice(0, 1)] });

    expect(summary.scorers).toEqual([{ id: 'verify-first-try', graded: 2, passed: 1, passRate: 0.5 }]);
  });

  it('should list no scorers when no run carries scores', () => {
    expect(summariseMetrics({ ...EMPTY, events: HEALED_RUN }).scorers).toEqual([]);
  });
});
