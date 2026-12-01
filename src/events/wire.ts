import type { Config } from '../config/env';
import type { Logger } from '../logging/logger';
import { loadTemplates, type TemplateSet } from '../templates/load';
import { SqliteEventLog } from './sqlite-event-log';

export interface IntakeExtras {
  /** Always present, so the workflow engine can emit whether or not anyone may read the stream. */
  eventLog: SqliteEventLog;
  templates?: TemplateSet;
  events?: { reader: SqliteEventLog; readToken: string };
}

/**
 * Builds the event log and loads ticket templates from config. A bad template folder throws, so the gateway
 * fails at startup instead of letting tickets through unchecked. Expired events are purged once here.
 */
export function wireIntakeExtras(config: Config, logger: Logger): IntakeExtras {
  const eventLog = new SqliteEventLog(config.SQLITE_DB_PATH, logger, { journalMode: config.SQLITE_JOURNAL_MODE });
  const purged = eventLog.purgeExpired(config.EVENTS_RETENTION_DAYS);
  if (purged > 0) logger.info({ purged, retentionDays: config.EVENTS_RETENTION_DAYS }, 'purged expired run events');
  const templates = config.TICKET_TEMPLATE_DIR === undefined ? undefined : loadTemplates(config.TICKET_TEMPLATE_DIR);
  const events = config.EVENTS_READ_TOKEN === undefined ? undefined : { reader: eventLog, readToken: config.EVENTS_READ_TOKEN };
  return { eventLog, templates, events };
}
