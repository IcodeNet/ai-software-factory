import { ConfigError, loadScanConfig } from '../../config/env';
import type { RunResult } from '../../scan/runner';
import { wireScans, type ScanConfig, type ScanWiring } from '../../scan/wire';
import { contextEnv, readEnvFile } from '../env-file';
import type { CliContext, CommandResult, Problem } from '../types';

export interface ScanRunLine {
  scanner: string;
  dimension: string;
  status: 'done' | 'failed';
  findings: number;
  ticketsCreated: number;
  heldBack: number;
  duplicates: number;
  rejectedLines: number;
  dryRun: boolean;
  /** Draft titles in a dry run, ticket references otherwise. */
  tickets: string[];
  error?: string;
}

export interface ScanRunData {
  envFile: { path: string; exists: boolean };
  runs: ScanRunLine[];
  /** True when the settings were refused, so nothing was tried and the problems say why. */
  refused: boolean;
}

export type ScanWirer = (config: ScanConfig) => ScanWiring;

const silent = { info: () => undefined, warn: () => undefined };

export const realScanWirer: ScanWirer = (config) => wireScans(config, silent);

function lineFor(result: RunResult): ScanRunLine {
  const report = result.report;
  return {
    scanner: result.scannerId,
    dimension: result.dimension,
    status: result.status,
    findings: report?.total ?? 0,
    ticketsCreated: report?.created.length ?? 0,
    heldBack: report?.heldBack.length ?? 0,
    duplicates: report?.duplicates.length ?? 0,
    rejectedLines: result.rejectedLines ?? 0,
    dryRun: report?.dryRun ?? true,
    tickets: report?.created.map((created) => created.ref?.ref ?? created.draft.title) ?? [],
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

/** Each scan rule names the setting that satisfies it; `doctor` says nothing about scans while they are off. */
export function scanFixFor(issue: string): string {
  if (issue.startsWith('SCAN_ADAPTERS is required')) return 'npm run factory -- config set SCAN_ADAPTERS=command   # also needs SCAN_COMMAND, or use SCAN_ADAPTERS=stryker';
  if (issue.startsWith('SCAN_COMMAND is required')) return 'npm run factory -- config set SCAN_COMMAND="node scripts/my-scan.js"   # a program that prints one JSON finding per line';
  if (issue.startsWith('SCAN_TICKET_PROJECT is required')) return 'npm run factory -- config set SCAN_TICKET_PROJECT=ENG   # or keep SCAN_DRY_RUN=true to only preview';
  return 'npm run factory -- config schema --json   # read the rule, then set the named settings';
}

/** Runs every scanner once, now, whatever the schedule says. A dry run is the default, so this is safe to try. */
export async function scanRunCommand(context: CliContext, wire: ScanWirer = realScanWirer): Promise<CommandResult<ScanRunData>> {
  const file = readEnvFile(context.envFile);
  const env = contextEnv(context);
  const envFile = { path: file.path, exists: file.exists };
  let config;
  try {
    config = loadScanConfig({ ...env, SCAN_ENABLED: 'true' });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const problems = error.issues.map((issue): Problem => ({ message: issue, fix: scanFixFor(issue) }));
    return { command: 'scan run', exitCode: 1, data: { envFile, runs: [], refused: true }, problems };
  }
  const scans = wire(config);
  try {
    const results = await scans.runNow();
    const runs = results.map(lineFor);
    const problems = results
      .filter((result) => result.status === 'failed')
      .map((result): Problem => ({ message: `scan ${result.scannerId} failed: ${result.error ?? 'unknown error'}`, fix: 'Run the scan command by hand in the repository and read its own error; the setting is SCAN_COMMAND (npm run factory -- config show)' }));
    return { command: 'scan run', exitCode: problems.length > 0 ? 1 : 0, data: { envFile, runs, refused: false }, problems };
  } finally {
    scans.close();
  }
}

export function formatScanRun(data: ScanRunData): string {
  if (data.refused) return `env file: ${data.envFile.path}`;
  if (data.runs.length === 0) return `env file: ${data.envFile.path}\nno scanner ran. Set SCAN_ADAPTERS and SCAN_COMMAND, then run again.`;
  return data.runs
    .flatMap((run) => [
      `${run.scanner} (${run.dimension}): ${run.status}`,
      ...(run.status === 'failed' ? [] : [`  ${run.findings} findings, ${run.ticketsCreated} ticket(s) ${run.dryRun ? 'drafted, none sent (dry run)' : 'created'}, ${run.heldBack} held back, ${run.duplicates} already ticketed${run.rejectedLines > 0 ? `, ${run.rejectedLines} output line(s) were not findings` : ''}`]),
      ...run.tickets.map((ticket) => `    - ${ticket}`),
    ])
    .join('\n');
}
