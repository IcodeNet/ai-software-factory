import type { RunCostRow } from './sqlite-run-cost-store';

export const DEFAULT_REPORT_LIMIT = 10;

/** Accepts `--last N` or a bare `N`; anything else falls back to the default. */
export function parseReportLimit(args: readonly string[]): number {
  const flagIndex = args.indexOf('--last');
  const raw = flagIndex >= 0 ? args[flagIndex + 1] : args[0];
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : DEFAULT_REPORT_LIMIT;
}

/** Plain aligned columns; amounts with six decimals so small runs do not round to zero. */
export function formatCostReport(rows: readonly RunCostRow[]): string {
  if (rows.length === 0) return 'no run costs recorded yet';
  const header = ['finished_at', 'workflow', 'run_id', 'status', 'amount', 'input', 'output', 'calls', 'estimated', 'unpriced'];
  const lines = rows.map((row) => [row.finishedAt, row.workflow, row.runId, row.status, `${row.amount.toFixed(6)} ${row.currency}`.trim(), String(row.input), String(row.output), String(row.calls), String(row.estimatedCalls), String(row.unpricedCalls)]);
  const widths = header.map((title, column) => Math.max(title.length, ...lines.map((line) => (line[column] ?? '').length)));
  return [header, ...lines].map((line) => line.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join('  ').trimEnd()).join('\n');
}
