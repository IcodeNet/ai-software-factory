import type { AuditEntry } from '../ports/gate';

export type AuditFormat = 'json' | 'csv';

const COLUMNS = ['who', 'when', 'gateId', 'itemId', 'decision', 'beforeHash', 'afterHash', 'reason'] as const;

/** Leading = + - @ or a tab would make a spreadsheet run the cell as a formula, so those cells get a quote prefix. */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function formatAudit(entries: readonly AuditEntry[], format: AuditFormat): string {
  if (format === 'json') return `${JSON.stringify(entries, null, 2)}\n`;
  const rows = entries.map((entry) => COLUMNS.map((column) => csvCell(entry[column])).join(','));
  return `${[COLUMNS.join(','), ...rows].join('\r\n')}\r\n`;
}
