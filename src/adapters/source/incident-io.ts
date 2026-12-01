/**
 * incident.io webhook source, built only from incident.io's published docs (read 2026-10-22):
 * - Webhooks and signing: https://docs.incident.io/api-reference/webhooks
 * - Payload schemas (OpenAPI): https://docs.incident.io/openapi/webhooks.json (`WebhookIncidentV2`)
 * - Signature scheme it points to: https://docs.svix.com/receiving/verifying-payloads/how-manual
 * Signed content is `<webhook-id>.<webhook-timestamp>.<raw body>`, HMAC-SHA256 keyed with the base64 part of the
 * `whsec_` secret, sent base64 as `v1,<sig>` (space-separated list) in `webhook-signature`.
 * Handled: `public_incident.incident_created_v2` and `public_incident.incident_updated_v2`. Private events carry
 * only an id, so they are ignored. Fields read: `id`, `reference`, `name`, `summary`, `permalink`, `mode`,
 * `severity.name`, `incident_status.category`, `updated_at`. Severity ranks are set per organisation, so they are
 * kept as a label and never mapped onto our scale.
 */
import { z } from 'zod';
import type { InboundRequest, LabelledWorkEvent, SourcePort } from '../../ports/source';
import { SourceAuthError, SourcePayloadError } from '../../ports/source';
import { checkedEvent, hmacBase64, nowIso, parseJsonBody, safeId, singleHeader, zodIssues } from './shared';
import { secretsMatch } from '../../lib/secret-compare';

export const INCIDENT_IO_ID = 'incident-io';

/** The scheme leaves the window to the receiver; five minutes matches the reference libraries' default. */
export const TIMESTAMP_TOLERANCE_SECONDS = 5 * 60;

export const HANDLED_EVENT_TYPES = ['public_incident.incident_created_v2', 'public_incident.incident_updated_v2'] as const;

const incidentSchema = z.looseObject({
  id: z.string().min(1).max(64),
  reference: z.string().min(1).max(64),
  name: z.string().min(1).max(1000),
  summary: z.string().max(100_000).optional(),
  permalink: z.url().optional(),
  mode: z.string().max(40),
  severity: z.looseObject({ name: z.string().max(100) }).optional(),
  incident_status: z.looseObject({ category: z.string().max(40) }),
  updated_at: z.string().max(40),
});

const envelopeSchema = z.looseObject({ event_type: z.string() });

export interface IncidentIoOptions {
  /** The endpoint's signing secret, `whsec_` prefix included. */
  secret: string;
  now?: () => Date;
}

function verify(request: InboundRequest, secret: string, now: () => Date): void {
  const id = singleHeader(request, 'webhook-id');
  const timestamp = singleHeader(request, 'webhook-timestamp');
  const signatures = singleHeader(request, 'webhook-signature');
  if (id === undefined || timestamp === undefined || signatures === undefined) throw new SourceAuthError(INCIDENT_IO_ID, 'missing webhook-id, webhook-timestamp or webhook-signature header');
  if (!/^\d{1,12}$/.test(timestamp)) throw new SourceAuthError(INCIDENT_IO_ID, 'webhook-timestamp is not a number');
  const ageSeconds = Math.abs(now().getTime() / 1000 - Number(timestamp));
  if (ageSeconds > TIMESTAMP_TOLERANCE_SECONDS) throw new SourceAuthError(INCIDENT_IO_ID, 'webhook-timestamp is outside the tolerance window');
  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret, 'base64');
  const expected = hmacBase64(key, Buffer.concat([Buffer.from(`${id}.${timestamp}.`, 'utf8'), request.rawBody]));
  const matches = signatures.split(' ').some((entry) => entry.startsWith('v1,') && secretsMatch(entry.slice(3), expected));
  if (!matches) throw new SourceAuthError(INCIDENT_IO_ID, 'webhook-signature does not match');
}

export function createIncidentIoSource(options: IncidentIoOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: INCIDENT_IO_ID,
    handleWebhook: async (request: InboundRequest): Promise<LabelledWorkEvent[]> => {
      verify(request, options.secret, now);
      const body = parseJsonBody(INCIDENT_IO_ID, request);
      const envelope = envelopeSchema.safeParse(body);
      if (!envelope.success) throw new SourcePayloadError(INCIDENT_IO_ID, zodIssues(envelope.error));
      const eventType = HANDLED_EVENT_TYPES.find((handled) => handled === envelope.data.event_type);
      if (eventType === undefined) return [];
      const incident = incidentSchema.safeParse((body as Record<string, unknown>)[eventType]);
      if (!incident.success) throw new SourcePayloadError(INCIDENT_IO_ID, zodIssues(incident.error));
      const value = incident.data;
      const key = safeId(value.id);
      const labels = [`mode:${value.mode}`, `status:${value.incident_status.category}`, ...(value.severity ? [`severity:${value.severity.name.toLowerCase().slice(0, 40)}`] : [])];
      return [
        checkedEvent(INCIDENT_IO_ID, {
          id: `${INCIDENT_IO_ID}:${key}:${safeId(value.updated_at)}`,
          kind: 'alert',
          source: INCIDENT_IO_ID,
          receivedAt: nowIso(now),
          title: `${value.reference}: ${value.name}`.slice(0, 1000),
          body: value.summary ?? '',
          links: value.permalink === undefined ? [] : [{ rel: 'origin', url: value.permalink }],
          fingerprint: `${INCIDENT_IO_ID}:${key}`,
          correlationId: `${INCIDENT_IO_ID}:${key}`,
          hops: 0,
          revision: 0,
          labels,
          raw: body,
        }),
      ];
    },
  };
}
