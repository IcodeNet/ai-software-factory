import { describe, expect, it } from 'vitest';
import type { RunCostRow } from './sqlite-run-cost-store';
import { summariseCosts } from './summary';

const ROW: RunCostRow = { runId: 'r1', workflow: 'ticket-to-pr', finishedAt: '2026-10-22T10:00:00.000Z', status: 'actual', currency: 'XTS', amount: 0.5, input: 100, output: 20, calls: 3, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 };

describe('summariseCosts', () => {
  it('should total one run under its day when one run finished that day', () => {
    expect(summariseCosts([ROW], 'day')).toEqual([{ period: '2026-10-22', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 }]);
  });

  it('should add up both runs in one bucket when two runs finished on the same day', () => {
    expect(summariseCosts([ROW, { ...ROW, runId: 'r2', finishedAt: '2026-10-22T18:30:00.000Z', amount: 0.25 }], 'day')).toEqual([
      { period: '2026-10-22', currency: 'XTS', amount: 0.75, input: 200, output: 40, runs: 2, calls: 6, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should split runs by UTC day when they finished on two days', () => {
    expect(summariseCosts([{ ...ROW, finishedAt: '2026-10-22T23:59:59.999Z' }, { ...ROW, runId: 'r2', finishedAt: '2026-10-23T00:00:00.000Z' }], 'day')).toEqual([
      { period: '2026-10-22', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
      { period: '2026-10-23', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should keep one week bucket when the week crosses a month end', () => {
    expect(summariseCosts([{ ...ROW, finishedAt: '2026-10-28T09:00:00.000Z' }, { ...ROW, runId: 'r2', finishedAt: '2026-11-01T20:00:00.000Z', amount: 0.25 }], 'week')).toEqual([
      { period: '2026-10-26', currency: 'XTS', amount: 0.75, input: 200, output: 40, runs: 2, calls: 6, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should start the week on Monday when the run finished on a Sunday', () => {
    expect(summariseCosts([{ ...ROW, finishedAt: '2026-10-25T12:00:00.000Z' }], 'week')).toEqual([
      { period: '2026-10-19', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should total runs by calendar month when the period is month', () => {
    expect(summariseCosts([ROW, { ...ROW, runId: 'r2', finishedAt: '2026-10-31T23:00:00.000Z', amount: 0.25 }, { ...ROW, runId: 'r3', finishedAt: '2026-11-01T00:00:00.000Z' }], 'month')).toEqual([
      { period: '2026-10', currency: 'XTS', amount: 0.75, input: 200, output: 40, runs: 2, calls: 6, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
      { period: '2026-11', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should keep currencies in separate buckets when runs in two currencies finished on one day', () => {
    expect(summariseCosts([ROW, { ...ROW, runId: 'r2', currency: 'XTB' }], 'day')).toEqual([
      { period: '2026-10-22', currency: 'XTB', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
      { period: '2026-10-22', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should sum to exactly 0.3 when amounts of 0.1 and 0.2 finished on one day', () => {
    expect(summariseCosts([{ ...ROW, amount: 0.1 }, { ...ROW, runId: 'r2', amount: 0.2 }], 'day')).toEqual([
      { period: '2026-10-22', currency: 'XTS', amount: 0.3, input: 200, output: 40, runs: 2, calls: 6, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should skip a run whose finish time is not a date when summarising', () => {
    expect(summariseCosts([ROW, { ...ROW, runId: 'r2', finishedAt: 'not a date' }], 'day')).toEqual([
      { period: '2026-10-22', currency: 'XTS', amount: 0.5, input: 100, output: 20, runs: 1, calls: 3, inexactRuns: 0, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });

  it('should return no buckets when there are no runs', () => {
    expect(summariseCosts([], 'day')).toEqual([]);
  });

  it('should count a run as inexact when its status is estimated', () => {
    expect(summariseCosts([ROW, { ...ROW, runId: 'r2', status: 'estimated', amount: 0.25 }], 'day')).toEqual([
      { period: '2026-10-22', currency: 'XTS', amount: 0.75, input: 200, output: 40, runs: 2, calls: 6, inexactRuns: 1, agentAmount: 0, agentInput: 0, cachedInput: 0 },
    ]);
  });
});
