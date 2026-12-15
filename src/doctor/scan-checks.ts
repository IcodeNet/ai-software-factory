import fs from 'node:fs';
import path from 'node:path';
import { splitCommand } from '../scan/command-scanner';
import { parseSchedule } from '../scan/schedule';
import { COMMENT_ONLY_TICKET_ADAPTERS } from '../adapters/ticket';
import type { CheckResult } from './checks';

export interface ScanCheckSettings {
  SCAN_ENABLED?: string;
  SCAN_ADAPTERS?: string;
  SCAN_COMMAND?: string;
  SCAN_SCHEDULE?: string;
  SCAN_DRY_RUN?: string;
  SCAN_TICKET_PROJECT?: string;
  TICKET_ADAPTER?: string;
  PATH?: string;
}

export interface ScanCheckDeps {
  /** True when the program can be started: a path that exists, or a name found on PATH. */
  programFound: (program: string, searchPath: string) => boolean;
}

export const realScanCheckDeps: ScanCheckDeps = {
  programFound: (program, searchPath) => {
    const candidates = program.includes('/') ? [program] : searchPath.split(path.delimiter).filter((dir) => dir !== '').map((dir) => path.join(dir, program));
    return candidates.some((candidate) => {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return fs.statSync(candidate).isFile();
      } catch {
        return false;
      }
    });
  },
};

const isTrue = (value: string | undefined): boolean => value?.trim().toLowerCase() === 'true';

/** Silent while scans are off. Once on, a scan that could never run, or would send tickets nowhere useful, shows here before the first night. */
export function checkScans(settings: ScanCheckSettings, deps: ScanCheckDeps): CheckResult[] {
  if (!isTrue(settings.SCAN_ENABLED)) return [];
  const results: CheckResult[] = [];

  const schedule = parseSchedule(settings.SCAN_SCHEDULE ?? '');
  if (schedule.errors.length > 0) results.push({ name: 'scan-schedule', ok: false, required: true, detail: schedule.errors[0] ?? 'invalid schedule' });
  else results.push({ name: 'scan-schedule', ok: schedule.entries.length > 0, required: false, detail: schedule.entries.length > 0 ? schedule.entries.map((entry) => `${entry.dimension}=${entry.interval}`).join(', ') : 'SCAN_SCHEDULE is empty, so no scan runs by itself (factory scan run still works)' });

  const adapters = (settings.SCAN_ADAPTERS ?? '').split(',').map((id) => id.trim()).filter((id) => id !== '');
  if (adapters.length === 0) results.push({ name: 'scan-adapters', ok: false, required: true, detail: 'SCAN_ADAPTERS is empty, so there is nothing to run' });
  if (adapters.includes('command')) {
    const program = splitCommand(settings.SCAN_COMMAND ?? '')[0];
    const found = program !== undefined && deps.programFound(program, settings.PATH ?? '');
    results.push({ name: 'scan-command', ok: found, required: true, detail: program === undefined ? 'SCAN_COMMAND is empty' : found ? program : `${program} was not found` });
  }

  const dryRun = settings.SCAN_DRY_RUN === undefined || isTrue(settings.SCAN_DRY_RUN);
  const adapter = settings.TICKET_ADAPTER ?? 'file';
  if (COMMENT_ONLY_TICKET_ADAPTERS.has(adapter)) {
    const detail = dryRun ? `TICKET_ADAPTER=${adapter} can only comment on tickets so far: dry-run previews work, but with SCAN_DRY_RUN off no scan ticket could be created` : `TICKET_ADAPTER=${adapter} can only comment on tickets so far, so scan tickets cannot be created`;
    results.push({ name: 'scan-ticket-adapter', ok: false, required: false, detail });
  }
  if (dryRun) results.push({ name: 'scan-dry-run', ok: true, required: false, detail: 'SCAN_DRY_RUN is on: findings are shown, no ticket is sent' });
  else {
    const hasProject = (settings.SCAN_TICKET_PROJECT ?? '').trim() !== '';
    results.push({ name: 'scan-ticket-project', ok: hasProject, required: true, detail: hasProject ? (settings.SCAN_TICKET_PROJECT ?? '') : 'SCAN_TICKET_PROJECT is empty' });
    if (adapter === 'file' || adapter === 'stdout') results.push({ name: 'scan-ticket-adapter', ok: false, required: false, detail: `TICKET_ADAPTER=${adapter}: scan tickets are written to a local ${adapter === 'file' ? 'folder' : 'log'}, not a tracker` });
  }
  return results;
}
