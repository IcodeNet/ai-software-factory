import { randomUUID } from 'node:crypto';
import { buildTicketAdapter } from '../adapters/ticket';
import type { Config } from '../config/env';
import { SqliteDedupeStore } from '../dedupe/sqlite-dedupe';
import { runCommand } from '../lib/run-command';
import type { AgentRunnerPort } from '../ports/agent-runner';
import type { ScannerPort } from '../ports/scanner';
import { createAgentScanner, IMPROVER_PERSONA } from './agent-scanner';
import { createCommandScanner, splitCommand } from './command-scanner';
import { createQueueTicketAdapter, type SubmitWorkItem } from './queue-ticket';
import { createStrykerScanner, STRYKER_REPORT } from './stryker-scanner';
import { runDue, runScanner, type RunResult, type ReportSettings, type ScanRunnerDeps } from './runner';
import { parseSchedule, ScanRunStore } from './schedule';

export type ScanConfig = Pick<
  Config,
  | 'SCAN_ENABLED' | 'SCAN_ADAPTERS' | 'SCAN_COMMAND' | 'SCAN_COMMAND_DIMENSION' | 'SCAN_SCHEDULE' | 'SCAN_DRY_RUN' | 'SCAN_MAX_TICKETS_PER_RUN'
  | 'SCAN_MIN_SEVERITY' | 'SCAN_TIMEOUT_MS' | 'SCAN_TICKET_PROJECT' | 'SCAN_TICKET_TYPE' | 'SQLITE_DB_PATH' | 'SQLITE_JOURNAL_MODE' | 'REPO_PATH'
  | 'TICKET_ADAPTER' | 'TICKET_DIR' | 'TICKET_TOKEN' | 'TICKET_URL' | 'TICKET_USER' | 'VCS_ORG_URL' | 'VCS_PROVIDER' | 'SELF_IMPROVE_MODE'
>;

/** What only the running gateway can give: the agent, its queue, and whether it is busy. The CLI's `scan run` gives none. */
export interface ScanGatewayParts {
  runAgent?: AgentRunnerPort;
  submit?: SubmitWorkItem;
  /** A scheduled tick is skipped while this is true, so a scan never competes with a ticket a person sent. */
  isBusy?: () => boolean;
  /** Work that rides the same tick, such as the AEEP repair job. It runs whether or not scans are on and is not skipped while a ticket is busy. */
  everyTick?: () => Promise<void>;
}

export interface ScanLogger {
  info: (fields: Record<string, unknown>, message: string) => void;
  warn: (fields: Record<string, unknown>, message: string) => void;
}

export interface ScanWiring {
  /** Starts the timer. Does nothing when scans are off. */
  start: () => void;
  /** Runs every scanner now, whatever the schedule says. Used by `factory scan run`. */
  runNow: () => Promise<RunResult[]>;
  store: ScanRunStore;
  /** True while a scan runs, from the timer or `runNow`. */
  isRunning: () => boolean;
  close: () => void;
}

/** A gap stays ticketed for this long. The shared intake window (minutes) is far too short for it. */
const SCAN_DEDUPE_WINDOW_MINUTES = 90 * 24 * 60;
const DEFAULT_STRYKER_COMMAND = 'npx stryker run';
/** The factory's one periodic tick. The AEEP repair job rides it (`src/gateway/aeep-pr-repair-wiring.ts`). */
export const CHECK_EVERY_MS = 15 * 60 * 1000;

export function buildScanners(config: Pick<ScanConfig, 'SCAN_ADAPTERS' | 'SCAN_COMMAND' | 'SCAN_COMMAND_DIMENSION' | 'SCAN_TIMEOUT_MS' | 'SCAN_MAX_TICKETS_PER_RUN'>, runAgent?: AgentRunnerPort): ScannerPort[] {
  const scanners: ScannerPort[] = [];
  if (config.SCAN_ADAPTERS.includes('agent') && runAgent !== undefined) {
    scanners.push(createAgentScanner({ runAgent, maxFindings: config.SCAN_MAX_TICKETS_PER_RUN, persona: IMPROVER_PERSONA, runCommand }));
  }
  if (config.SCAN_ADAPTERS.includes('command') && config.SCAN_COMMAND !== undefined) {
    scanners.push(createCommandScanner('command', { dimension: config.SCAN_COMMAND_DIMENSION, command: splitCommand(config.SCAN_COMMAND), timeoutMs: config.SCAN_TIMEOUT_MS }));
  }
  if (config.SCAN_ADAPTERS.includes('stryker')) {
    const sharesCommand = config.SCAN_ADAPTERS.includes('command');
    const strykerCommand = sharesCommand || config.SCAN_COMMAND === undefined ? DEFAULT_STRYKER_COMMAND : config.SCAN_COMMAND;
    scanners.push(createStrykerScanner('stryker', { reportPath: STRYKER_REPORT, command: splitCommand(strykerCommand), timeoutMs: config.SCAN_TIMEOUT_MS }));
  }
  return scanners;
}

export function reportSettings(config: ScanConfig): ReportSettings {
  return { project: config.SCAN_TICKET_PROJECT ?? '', ticketType: config.SCAN_TICKET_TYPE, minSeverity: config.SCAN_MIN_SEVERITY, maxTickets: config.SCAN_MAX_TICKETS_PER_RUN, dryRun: config.SCAN_DRY_RUN };
}

export function wireScans(config: ScanConfig, logger: ScanLogger, parts: ScanGatewayParts = {}): ScanWiring {
  const sqlite = { journalMode: config.SQLITE_JOURNAL_MODE };
  const store = new ScanRunStore(config.SQLITE_DB_PATH, sqlite);
  const dedupe = new SqliteDedupeStore(config.SQLITE_DB_PATH, { windowMinutes: SCAN_DEDUPE_WINDOW_MINUTES, ...sqlite });
  const abort = new AbortController();
  const deps: ScanRunnerDeps = {
    store,
    dedupe,
    ticket: config.SELF_IMPROVE_MODE === 'auto' && parts.submit !== undefined ? createQueueTicketAdapter(parts.submit) : buildTicketAdapter(config),
    scanners: buildScanners(config, parts.runAgent),
    repoPath: config.REPO_PATH,
    now: () => new Date(),
    newId: () => `scan-${randomUUID()}`,
    log: (message) => logger.info({}, message),
  };
  const settings = reportSettings(config);
  const schedule = parseSchedule(config.SCAN_SCHEDULE ?? '').entries;
  let running = false;
  let timer: NodeJS.Timeout | undefined;

  /** One scan at a time, so a slow scanner is not started twice by the next tick. */
  async function guarded<T>(work: () => Promise<T[]>): Promise<T[]> {
    if (running) return [];
    running = true;
    try {
      return await work();
    } finally {
      running = false;
    }
  }

  const tick = () => {
    if (parts.everyTick !== undefined) void parts.everyTick().catch((error: unknown) => logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'periodic task failed'));
    if (!config.SCAN_ENABLED) return;
    if (parts.isBusy?.() === true) {
      logger.info({}, 'scan tick skipped: a ticket is queued or running');
      return;
    }
    void guarded(() => runDue(schedule, settings, deps, abort.signal)).catch((error: unknown) => logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'scan tick failed'));
  };

  return {
    start: () => {
      if (!config.SCAN_ENABLED && parts.everyTick === undefined) return;
      const interrupted = config.SCAN_ENABLED ? store.failInterrupted() : 0;
      if (interrupted > 0) logger.warn({ interrupted }, 'marked scans left running by a crash as failed');
      timer = setInterval(tick, CHECK_EVERY_MS);
      timer.unref();
      tick();
    },
    runNow: () =>
      guarded(async () => {
        const results: RunResult[] = [];
        for (const scanner of deps.scanners) results.push(await runScanner(scanner, settings, deps, abort.signal));
        return results;
      }),
    store,
    isRunning: () => running,
    close: () => {
      if (timer !== undefined) clearInterval(timer);
      abort.abort();
      store.close();
      dedupe.close();
    },
  };
}
