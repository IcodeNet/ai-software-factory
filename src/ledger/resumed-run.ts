import { finalStateOf, resultOf } from '../gateway/job-result';
import type { JournalMode } from '../memory/sqlite-store';
import type { WorkItem } from '../ports/work-item';
import { SqliteJobLedger, type JobLedgerOptions } from './job-ledger';

/** The ledger's `source` for a run started by `factory resume`, so the Dashboard shows where the row came from. */
export const RESUME_SOURCE = 'factory-resume';

/** A job key that is safe to show in a command and pass to `factory resume --job`: a ticket id, or a source's event id such as the tracker source's `<source id>:<ticket key>`; no leading dash. */
export const JOB_KEY_PATTERN = /^(?!-)[A-Za-z0-9._:/-]{1,200}$/;

export interface ResumedRunSettings {
  JOB_LEDGER_ENABLED: boolean;
  SQLITE_DB_PATH: string;
  SQLITE_JOURNAL_MODE: JournalMode;
}

/**
 * Records the outcome of a resumed run as a newer, finished row for the job key of the hold it answers, so the
 * "waiting on you" inbox (ADR 0132) drops the old hold, or lists the new one when the run is held again. With the
 * ledger off nothing is opened or written. Returns the new row's id.
 */
export function recordResumedRun(settings: ResumedRunSettings, jobKey: string, item: WorkItem, outcome: unknown, options: JobLedgerOptions = {}): string | undefined {
  if (!settings.JOB_LEDGER_ENABLED) return undefined;
  const ledger = new SqliteJobLedger(settings.SQLITE_DB_PATH, { journalMode: settings.SQLITE_JOURNAL_MODE, ...options });
  try {
    return ledger.recordFinished(jobKey, { source: RESUME_SOURCE, summary: item.title, payload: { kind: 'work-item', item } }, finalStateOf(outcome), resultOf(outcome));
  } finally {
    ledger.close();
  }
}
