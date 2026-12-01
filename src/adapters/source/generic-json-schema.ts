import { z } from 'zod';
import { LINK_RELATIONS, SEVERITIES, WORK_EVENT_KINDS } from '../../ports/work-event';

/** Version 1 of the neutral input format. The spec is docs/architecture/generic-json-format.md; keep both in step. */
export const GENERIC_JSON_VERSION = 1;

export const MAX_BATCH_EVENTS = 100;

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,120}$/;

export const genericJsonEventSchema = z.strictObject({
  version: z.literal(GENERIC_JSON_VERSION),
  id: z.string().regex(ID_PATTERN, 'must be 1 to 120 letters, digits, ".", "_", ":" or "-"'),
  kind: z.enum(WORK_EVENT_KINDS),
  title: z.string().trim().min(1).max(1000),
  body: z.string().max(100_000).default(''),
  severity: z.enum(SEVERITIES).optional(),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  environment: z.string().trim().min(1).max(100).optional(),
  service: z.string().trim().min(1).max(200).optional(),
  labels: z.array(z.string().trim().min(1).max(50)).max(20).default([]),
  fingerprint: z.string().trim().min(1).max(160).optional(),
  links: z
    .array(z.strictObject({ rel: z.enum(LINK_RELATIONS), url: z.url({ protocol: /^https?$/ }), title: z.string().max(500).optional() }))
    .max(20)
    .default([]),
  revision: z.number().int().min(0).default(0),
});

export type GenericJsonEvent = z.infer<typeof genericJsonEventSchema>;

export const genericJsonBatchSchema = z.strictObject({ events: z.array(genericJsonEventSchema).min(1).max(MAX_BATCH_EVENTS) });

/** A body with an `events` key is a batch; anything else is one event. Choosing first keeps zod's errors specific. */
export function genericJsonBodySchemaFor(body: unknown): z.ZodType<GenericJsonEvent[]> {
  const isBatch = typeof body === 'object' && body !== null && 'events' in body;
  return isBatch ? genericJsonBatchSchema.transform((batch) => batch.events) : genericJsonEventSchema.transform((event) => [event]);
}
