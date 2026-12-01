import { describe, expect, it } from 'vitest';
import { formatCostReport, parseReportLimit } from './report';

describe('parseReportLimit', () => {
  it('should read the number after --last when the flag is given', () => {
    expect(parseReportLimit(['--last', '3'])).toBe(3);
  });

  it('should read a bare number when no flag is given', () => {
    expect(parseReportLimit(['7'])).toBe(7);
  });

  it('should fall back to ten when the value is not a positive integer', () => {
    expect(parseReportLimit(['--last', 'many'])).toBe(10);
  });
});

describe('formatCostReport', () => {
  it('should say nothing is recorded when there are no rows', () => {
    expect(formatCostReport([])).toBe('no run costs recorded yet');
  });

  it('should print one aligned line per run when rows exist', () => {
    const report = formatCostReport([{ runId: 'r1', workflow: 'ticket-to-pr', finishedAt: '2026-10-22T10:00:00.000Z', status: 'estimated', currency: 'XTS', amount: 0.5, input: 100, output: 20, calls: 3, estimatedCalls: 1, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 }]);

    expect(report).toBe(
      [
        'finished_at               workflow      run_id  status     amount        input  output  calls  estimated  unpriced',
        '2026-10-22T10:00:00.000Z  ticket-to-pr  r1      estimated  0.500000 XTS  100    20      3      1          0',
      ].join('\n'),
    );
  });
});
