import type { Config } from '../config/env';
import { startPurgeTimer } from '../lib/purge-timer';
import type { Logger } from '../logging/logger';
import { loadTemplates, type TemplateSet } from '../templates/load';
import { SqliteEventLog } from './sqlite-event-log';

export interface IntakeExtras {
  /** Always present, so the workflow engine can emit whether or not anyone may read the stream. */
  eventLog: SqliteEventLog;
  templates?: TemplateSet;
  events?: { reader: SqliteEventLog; readToken: string };
  /** Stops the purge timer, then closes the event log. */
  close: () => void;
}

function purgeRunEvents(eventLog: SqliteEventLog, retentionDays: number, logger: Logger): void {
  const purged = eventLog.purgeExpired(retentionDays);
  if (purged > 0) logger.info({ purged, retentionDays }, 'purged expired run events');
}

/**
 * Builds the event log and loads ticket templates from config. A bad template folder throws, so the gateway
 * fails at startup instead of letting tickets through unchecked. Expired events are purged here, then every
 * JOB_LEDGER_PURGE_HOURS on a timer that never holds the process open (ADR 0021 amendment).
 */
export function wireIntakeExtras(config: Config, logger: Logger): IntakeExtras {
  const eventLog = new SqliteEventLog(config.SQLITE_DB_PATH, logger, { journalMode: config.SQLITE_JOURNAL_MODE });
  const purge = () => purgeRunEvents(eventLog, config.EVENTS_RETENTION_DAYS, logger);
  purge();
  const templates = config.TICKET_TEMPLATE_DIR === undefined ? undefined : loadTemplates(config.TICKET_TEMPLATE_DIR);
  const stopPurge = startPurgeTimer(config.JOB_LEDGER_PURGE_HOURS, purge, logger, 'timed run event purge failed');
  const events = config.EVENTS_READ_TOKEN === undefined ? undefined : { reader: eventLog, readToken: config.EVENTS_READ_TOKEN };
  const close = () => {
    stopPurge();
    eventLog.close();
  };
  return { eventLog, templates, events, close };
}
