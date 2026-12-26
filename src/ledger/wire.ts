import { z } from 'zod';
import { PLAN_RESUME_SOURCE } from '../gateway/job-result';
import { startPurgeTimer } from '../lib/purge-timer';
import type { Logger } from '../logging/logger';
import type { JournalMode } from '../memory/sqlite-store';
import type { LabelledWorkEvent } from '../ports/source';
import { workEventSchema } from '../ports/work-event';
import type { WorkItem } from '../ports/work-item';
import type { Job, JobRebuilder } from '../gateway/job-queue';
import { SqliteDeliveryIdStore, type DeliveryIdStore } from './delivery-ids';
import { SqliteJobLedger, type JobLedgerPort, type JobRecordInput } from './job-ledger';

export const LEGACY_WEBHOOK_SOURCE = 'jira-or-ado';

const workItemSchema = z.object({ id: z.string(), title: z.string(), description: z.string(), acceptanceCriteria: z.string(), origin: z.string().max(2000).optional() });

/** Where a ticket job came from. A plan stage runs only for `webhook`; any other stored value, or none, counts as `scan`, and never stops the row from being recovered. */
export type WorkItemOrigin = 'webhook' | 'scan';

const payloadSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('work-item'), item: workItemSchema, origin: z.unknown().optional() }),
  z.object({ kind: z.literal('plan-resume'), gateId: z.string().min(1).max(200), decision: z.enum(['confirmed', 'revise']) }),
  z.object({ kind: z.literal('event'), event: workEventSchema.omit({ raw: true }).extend({ labels: z.array(z.string()).optional() }) }),
]);

/**
 * A ticket job from the legacy webhook route or a scan. The summary is the title; the ledger redacts and shortens it.
 * `origin` sits beside the item, not in it: the item's own `origin` is the ticket's address on its tracker.
 */
export function workItemRecord(item: WorkItem, origin: WorkItemOrigin): JobRecordInput {
  return { source: LEGACY_WEBHOOK_SOURCE, summary: item.title, payload: { kind: 'work-item', item, origin } };
}

/** A confirmed plan's resume job (ADR 0130). Only ids are stored: the ticket and the plan stay in the gate store. */
export function planResumeRecord(gateId: string, ticketId: string, decision: 'confirmed' | 'revise' = 'confirmed'): JobRecordInput {
  return { source: PLAN_RESUME_SOURCE, summary: decision === 'revise' ? `plan ${ticketId} again after changes were asked for` : `resume ${ticketId} after its plan was approved`, payload: { kind: 'plan-resume', gateId, decision } };
}

/** `raw` is the vendor payload; it is left out, so a recovered run works from the neutral fields only. */
export function eventRecord(event: LabelledWorkEvent): JobRecordInput {
  const { raw: _raw, ...neutral } = event;
  return { source: event.source, summary: event.title, payload: { kind: 'event', event: neutral } };
}

export interface JobRunners {
  runWorkItem: (item: WorkItem, origin: WorkItemOrigin) => Promise<unknown>;
  runEvent: (event: LabelledWorkEvent) => Promise<unknown>;
  /** Resumes a confirmed plan; a rebuilt job is `recovered`, so it may run again after its own claim. Unset fails such a row. */
  runPlanResume?: (gateId: string, recovered: boolean) => Promise<unknown>;
}

/** A row whose payload no longer parses is reported as not rebuildable and marked failed by the queue. */
export function jobRebuilder(runners: JobRunners): JobRebuilder {
  return (row): Job | undefined => {
    const parsed = payloadSchema.safeParse(row.payload);
    if (!parsed.success) return undefined;
    const payload = parsed.data;
    if (payload.kind === 'plan-resume') {
      const resume = runners.runPlanResume;
      return resume === undefined ? undefined : () => resume(payload.gateId, true);
    }
    if (payload.kind === 'work-item') return () => runners.runWorkItem(payload.item, payload.origin === 'webhook' ? 'webhook' : 'scan');
    return () => runners.runEvent({ ...payload.event, raw: undefined });
  };
}

export interface IntakeDurabilitySettings {
  SQLITE_DB_PATH: string;
  SQLITE_JOURNAL_MODE: JournalMode;
  JOB_LEDGER_ENABLED: boolean;
  JOB_LEDGER_RETENTION_DAYS: number;
  JOB_LEDGER_PURGE_HOURS: number;
  DELIVERY_ID_TTL_MINUTES: number;
  WEBHOOK_RATE_LIMIT_PER_MINUTE: number;
  WEBHOOK_MAX_AGE_SECONDS: number;
}

export interface IntakeDurability {
  ledger?: SqliteJobLedger;
  /** Passed to createApp as `intake`; every field unset keeps the webhook routes as they were. */
  intake: { deliveryIds?: DeliveryIdStore; rateLimitPerMinute: number; maxAgeSeconds: number };
  close: () => void;
}

/** Jobs first, so a steering note whose job row goes in this pass goes with it (ADR 0134 amendment). */
function purgeLedger(ledger: SqliteJobLedger, retentionDays: number, logger: Logger): void {
  const purged = ledger.purgeFinished(retentionDays);
  if (purged > 0) logger.info({ purged, retentionDays }, 'purged finished jobs from the ledger');
  const steers = ledger.purgeSteers(retentionDays);
  if (steers > 0) logger.info({ purged: steers, retentionDays }, 'purged old steering notes from the ledger');
}

function purgeDeliveryIds(deliveryIds: DeliveryIdStore, logger: Logger): void {
  const purged = deliveryIds.purgeExpired();
  if (purged > 0) logger.info({ purged }, 'purged expired delivery ids');
}

/**
 * Each part is off unless its setting is set. Old finished rows and expired delivery ids are purged once here, then
 * every JOB_LEDGER_PURGE_HOURS on timers that never hold the process open. Only expired delivery ids go, so a repeat
 * inside DELIVERY_ID_TTL_MINUTES is still answered as a duplicate.
 */
export function wireIntakeDurability(settings: IntakeDurabilitySettings, logger: Logger): IntakeDurability {
  const journalMode = settings.SQLITE_JOURNAL_MODE;
  const hours = settings.JOB_LEDGER_PURGE_HOURS;
  const ledger = settings.JOB_LEDGER_ENABLED ? new SqliteJobLedger(settings.SQLITE_DB_PATH, { journalMode }) : undefined;
  const stops: Array<() => void> = [];
  if (ledger) {
    purgeLedger(ledger, settings.JOB_LEDGER_RETENTION_DAYS, logger);
    stops.push(startPurgeTimer(hours, () => purgeLedger(ledger, settings.JOB_LEDGER_RETENTION_DAYS, logger), logger, 'timed ledger purge failed'));
  }
  const deliveryIds = settings.DELIVERY_ID_TTL_MINUTES > 0 ? new SqliteDeliveryIdStore(settings.SQLITE_DB_PATH, { ttlMinutes: settings.DELIVERY_ID_TTL_MINUTES, journalMode }) : undefined;
  if (deliveryIds) {
    purgeDeliveryIds(deliveryIds, logger);
    stops.push(startPurgeTimer(hours, () => purgeDeliveryIds(deliveryIds, logger), logger, 'timed delivery id purge failed'));
  }
  return {
    ...(ledger === undefined ? {} : { ledger }),
    intake: { ...(deliveryIds === undefined ? {} : { deliveryIds }), rateLimitPerMinute: settings.WEBHOOK_RATE_LIMIT_PER_MINUTE, maxAgeSeconds: settings.WEBHOOK_MAX_AGE_SECONDS },
    close: () => {
      for (const stop of stops) stop();
      ledger?.close();
      deliveryIds?.close();
    },
  };
}

/** Undefined unless both the ledger and the delivery-id store are on; looks back over the same window as the receipts. */
export function alreadyRecordedFor(ledger: Pick<JobLedgerPort, 'hasKeySince'> | undefined, ttlMinutes: number, now: () => Date = () => new Date()): ((eventId: string) => boolean) | undefined {
  if (ledger === undefined || ttlMinutes <= 0) return undefined;
  return (eventId) => ledger.hasKeySince(eventId, new Date(now().getTime() - ttlMinutes * 60_000).toISOString());
}
