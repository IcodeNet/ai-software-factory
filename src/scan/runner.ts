import type { ScannerPort, ScanDimension } from '../ports/scanner';
import { reportFindings, type ReportDeps, type ReportOptions, type ScanReport } from './report';
import { isDue, type ScheduleEntry, type ScanRunStore } from './schedule';

export interface ScanRunnerDeps extends ReportDeps {
  store: Pick<ScanRunStore, 'start' | 'finish' | 'lastStartMs'>;
  scanners: ScannerPort[];
  repoPath: string;
  now: () => Date;
  newId: () => string;
  /** Short message for the log; never the findings themselves. */
  log: (message: string) => void;
}

export type ReportSettings = Omit<ReportOptions, 'scannerId' | 'dimension' | 'runId'>;

export interface RunResult {
  runId: string;
  scannerId: string;
  dimension: ScanDimension;
  status: 'done' | 'failed';
  report?: ScanReport;
  rejectedLines?: number;
  error?: string;
}

/**
 * Runs one scanner and records the run. A scanner that throws, hangs past its timeout or prints nonsense becomes a
 * failed run with a reason. Nothing here can stop the gateway or a ticket from a person.
 */
export async function runScanner(scanner: ScannerPort, settings: ReportSettings, deps: ScanRunnerDeps, signal?: AbortSignal): Promise<RunResult> {
  const runId = deps.newId();
  deps.store.start(runId, scanner.dimension, scanner.id, settings.dryRun);
  try {
    const outcome = await scanner.scan(deps.repoPath, signal);
    const report = await reportFindings(outcome.findings, { ...settings, scannerId: scanner.id, dimension: scanner.dimension, runId }, deps);
    deps.store.finish(runId, { status: 'done', findings: report.total, ticketsCreated: report.created.length, heldBack: report.heldBack.length, duplicates: report.duplicates.length });
    deps.log(`scan ${scanner.id} (${scanner.dimension}): ${report.total} findings, ${report.created.length} tickets${report.dryRun ? ' (dry run)' : ''}, ${report.heldBack.length} held back`);
    return { runId, scannerId: scanner.id, dimension: scanner.dimension, status: 'done', report, rejectedLines: outcome.rejected };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    deps.store.finish(runId, { status: 'failed', error: reason.slice(0, 500) });
    deps.log(`scan ${scanner.id} (${scanner.dimension}) failed: ${reason.slice(0, 200)}`);
    return { runId, scannerId: scanner.id, dimension: scanner.dimension, status: 'failed', error: reason };
  }
}

/** Runs every scanner of each dimension that is due. One scanner failing does not stop the next. Returns what ran. */
export async function runDue(schedule: ScheduleEntry[], settings: ReportSettings, deps: ScanRunnerDeps, signal?: AbortSignal): Promise<RunResult[]> {
  const results: RunResult[] = [];
  for (const entry of schedule) {
    if (signal?.aborted === true) break;
    if (!isDue(deps.store.lastStartMs(entry.dimension), entry.interval, deps.now().getTime())) continue;
    for (const scanner of deps.scanners.filter((candidate) => candidate.dimension === entry.dimension)) {
      results.push(await runScanner(scanner, settings, deps, signal));
    }
  }
  return results;
}
