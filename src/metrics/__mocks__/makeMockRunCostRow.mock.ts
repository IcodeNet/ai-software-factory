import type { RunCostRow } from '../../cost/sqlite-run-cost-store';

/** An exactly priced run of job ACME-1; override the fields under test. */
export function makeMockRunCostRow(overrides: Partial<RunCostRow> = {}): RunCostRow {
  return {
    runId: 'ticket-to-pr:ACME-1:a1',
    workflow: 'ticket-to-pr',
    finishedAt: '2026-11-20T09:30:00.000Z',
    status: 'actual',
    currency: 'USD',
    amount: 0.5,
    input: 1000,
    output: 200,
    calls: 2,
    estimatedCalls: 0,
    unpricedCalls: 0,
    agentAmount: 0.4,
    agentCalls: 1,
    cachedInput: 0,
    agentInput: 800,
    ...overrides,
  };
}
