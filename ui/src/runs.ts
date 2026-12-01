export interface RunSummary {
  runId: string;
  workflow: string;
  status: string;
  startedAt: string;
  lastEventAt: string;
  eventCount: number;
}

function isRunSummary(value: unknown): value is RunSummary {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record.runId === 'string' && typeof record.workflow === 'string' && typeof record.status === 'string' && typeof record.startedAt === 'string' && typeof record.lastEventAt === 'string' && typeof record.eventCount === 'number';
}

/** The gateway answers `{ runs: [...] }`. Anything else yields an empty list, never a crash. */
export function runsFromResponse(body: unknown): RunSummary[] {
  if (typeof body !== 'object' || body === null) return [];
  const runs = (body as Record<string, unknown>).runs;
  return Array.isArray(runs) ? runs.filter(isRunSummary) : [];
}
