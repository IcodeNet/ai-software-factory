import { describe, expect, it } from 'vitest';
import { cacheLine, chartRows, costTotals, limitLine } from './cost-summary';

const DAY = { period: '2026-10-28', currency: 'USD', amount: 0.3, agentAmount: 0.1, runs: 2, inexactRuns: 1 };

describe('costTotals', () => {
  it('should split the total into agents and models without float drift', () => {
    expect(costTotals([DAY, { ...DAY, period: '2026-10-29', amount: 0.2, agentAmount: 0.2 }])).toEqual({ currency: 'USD', total: '0.50', agents: '0.30', models: '0.20', runs: 4, inexactRuns: 2 });
  });

  it('should give zeros when there are no buckets', () => {
    expect(costTotals([])).toEqual({ currency: '', total: '0.00', agents: '0.00', models: '0.00', runs: 0, inexactRuns: 0 });
  });
});

describe('chartRows', () => {
  it('should give the model part as the amount minus the agent part', () => {
    expect(chartRows([DAY])).toEqual([{ period: '2026-10-28', agents: 0.1, models: 0.2 }]);
  });
});

describe('limitLine', () => {
  it('should show the share used when the limit is not reached', () => {
    expect(limitLine({ spent: 2.5, limit: 10, currency: 'USD', period: 'month', reached: false })).toBe('Spending limit: 2.50 of 10.00 USD this month (25%).');
  });

  it('should say that agent runs are stopped and cap the share at 100 when the limit is passed', () => {
    expect(limitLine({ spent: 10.3, limit: 10, currency: 'USD', period: 'day', reached: true })).toBe('Spending limit: 10.30 of 10.00 USD this day (100%). Reached: no new agent run starts until the next day.');
  });
});

describe('cacheLine', () => {
  it('should give the share of agent input served from cache, rounded down, across buckets', () => {
    expect(cacheLine([{ agentInput: 300, cachedInput: 200 }, { agentInput: 0, cachedInput: 0 }])).toBe('Agent cache hits: 66% of agent input (200 of 300 tokens).');
  });

  it('should be empty when no agent input was recorded, so old data shows nothing wrong', () => {
    expect(cacheLine([{}, { agentInput: 0, cachedInput: 0 }])).toBe('');
  });
});
