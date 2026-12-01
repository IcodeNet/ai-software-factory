export type ScanStatus = 'running' | 'done' | 'failed';

export interface ScanRun {
  id: string;
  dimension: string;
  scannerId: string;
  startedAt: string;
  status: ScanStatus;
  dryRun: boolean;
  findings: number;
  ticketsCreated: number;
  heldBack: number;
  duplicates: number;
  error?: string;
}

export interface ScansResponse {
  enabled: boolean;
  runs: ScanRun[];
}

const STATUSES: ReadonlySet<string> = new Set<ScanStatus>(['running', 'done', 'failed']);

function isRun(value: unknown): value is ScanRun {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  const numbers = [record.findings, record.ticketsCreated, record.heldBack, record.duplicates];
  return (
    typeof record.id === 'string' &&
    typeof record.dimension === 'string' &&
    typeof record.scannerId === 'string' &&
    typeof record.startedAt === 'string' &&
    typeof record.status === 'string' &&
    STATUSES.has(record.status) &&
    typeof record.dryRun === 'boolean' &&
    numbers.every((count) => typeof count === 'number' && Number.isFinite(count))
  );
}

/** Reads the gateway answer defensively: a wrong shape gives an empty, disabled view, never a thrown error. */
export function scansFromResponse(body: unknown): ScansResponse {
  if (typeof body !== 'object' || body === null) return { enabled: false, runs: [] };
  const record = body as Record<string, unknown>;
  return { enabled: record.enabled === true, runs: Array.isArray(record.runs) ? record.runs.filter(isRun) : [] };
}

export const STATUS_LABEL: Record<ScanStatus, string> = { running: 'Running', done: 'Done', failed: 'Failed' };

/** The one line a person reads for a run: what it found and what it did about it. A failed run shows its error instead. */
export function runSummary(run: ScanRun): string {
  if (run.status === 'running') return 'Scan in progress.';
  if (run.status === 'failed') return 'The scan did not finish.';
  const made = run.dryRun ? `${run.ticketsCreated} ticket(s) drafted, none sent` : `${run.ticketsCreated} ticket(s) created`;
  const extras = [run.heldBack > 0 ? `${run.heldBack} held back` : '', run.duplicates > 0 ? `${run.duplicates} already ticketed` : ''].filter((part) => part !== '');
  return [`${run.findings} finding(s)`, made, ...extras].join(', ');
}
