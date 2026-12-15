import { describe, expect, it, vi } from 'vitest';
import { AGENT_RUN_OK } from '../ports/agent-runner';
import { limitAgent, limitReason, periodStart, spendStatus, type SpendStatus } from './limit';
import type { RunCostRow } from './sqlite-run-cost-store';

const ROW: RunCostRow = { runId: 'r1', workflow: 'ticket-to-pr', finishedAt: '2026-10-28T09:00:00.000Z', status: 'actual', currency: 'USD', amount: 0.1, input: 1, output: 1, calls: 1, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0.1, agentCalls: 1, cachedInput: 0, agentInput: 0 };
const NOW = new Date('2026-10-28T12:00:00.000Z');
const REQUEST = { agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'low' as const };

describe('periodStart', () => {
  it('should start the day at UTC midnight', () => {
    expect(periodStart(NOW, 'day').toISOString()).toBe('2026-10-28T00:00:00.000Z');
  });

  it('should start the week on the Monday when today is a Wednesday', () => {
    expect(periodStart(NOW, 'week').toISOString()).toBe('2026-10-26T00:00:00.000Z');
  });

  it('should start the week six days back when today is a Sunday', () => {
    expect(periodStart(new Date('2026-11-01T23:00:00.000Z'), 'week').toISOString()).toBe('2026-10-26T00:00:00.000Z');
  });

  it('should start the month on the first', () => {
    expect(periodStart(NOW, 'month').toISOString()).toBe('2026-10-01T00:00:00.000Z');
  });
});

describe('spendStatus', () => {
  it('should add amounts without float drift and reach the limit when the sum equals it', () => {
    const rows = [ROW, { ...ROW, runId: 'r2', amount: 0.2 }];

    expect(spendStatus(rows, { amount: 0.3, period: 'day', currency: 'USD' }, NOW)).toEqual({ spent: 0.3, limit: 0.3, currency: 'USD', period: 'day', since: '2026-10-28T00:00:00.000Z', reached: true });
  });

  it('should leave out runs from before the period', () => {
    const rows = [ROW, { ...ROW, runId: 'old', finishedAt: '2026-10-27T23:59:59.999Z', amount: 5 }];

    expect(spendStatus(rows, { amount: 1, period: 'day', currency: 'USD' }, NOW)).toMatchObject({ spent: 0.1, reached: false });
  });

  it('should leave out runs priced in another currency', () => {
    const rows = [ROW, { ...ROW, runId: 'xts', currency: 'XTS', amount: 50 }];

    expect(spendStatus(rows, { amount: 1, period: 'month', currency: 'USD' }, NOW)).toMatchObject({ spent: 0.1, reached: false });
  });
});

describe('limitReason', () => {
  it('should name the amount, the limit, the period and the fix', () => {
    const status: SpendStatus = { spent: 10.5, limit: 10, currency: 'USD', period: 'month', since: '2026-10-01T00:00:00.000Z', reached: true };

    expect(limitReason(status)).toBe('spending limit reached: 10.50 of 10.00 USD spent this month. Fix: raise COST_LIMIT, or wait for the next month');
  });
});

describe('limitAgent', () => {
  const under: SpendStatus = { spent: 1, limit: 10, currency: 'USD', period: 'month', since: '', reached: false };

  it('should run the agent when the spend is under the limit', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    expect(await limitAgent(runner, () => under)(REQUEST)).toEqual(AGENT_RUN_OK);
  });

  it('should refuse without running the agent, not retry, and mark the run not started when the limit is reached', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    const result = await limitAgent(runner, () => ({ ...under, spent: 10, reached: true }))(REQUEST);

    expect({ result, ran: runner.mock.calls.length }).toEqual({ result: { status: 'failed', reason: 'spending limit reached: 10.00 of 10.00 USD spent this month. Fix: raise COST_LIMIT, or wait for the next month', retryable: false, notStarted: true }, ran: 0 });
  });
});
