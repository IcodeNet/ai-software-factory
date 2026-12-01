import type { InboundRequest, LabelledWorkEvent, SourcePort } from '../../ports/source';
import { SourcePayloadError } from '../../ports/source';
import { genericJsonBodySchemaFor, type GenericJsonEvent } from './generic-json-schema';
import { checkedEvent, hashFingerprint, normaliseTitle, nowIso, parseJsonBody, requireHexSignature, zodIssues } from './shared';

export const GENERIC_JSON_ID = 'generic-json';

/** Our own header name, so a sender never mistakes it for a vendor's. Spec: docs/architecture/generic-json-format.md. */
export const GENERIC_JSON_SIGNATURE_HEADER = 'x-factory-signature-256';

export interface GenericJsonOptions {
  secret: string;
  now?: () => Date;
}

/** Shared with the drop-folder source, which reads the same shape from disk under its own id. */
export function toWorkEvent(source: string, event: GenericJsonEvent, receivedAt: string): LabelledWorkEvent {
  const id = `${source}:${event.id}`;
  const fingerprint = event.fingerprint === undefined ? hashFingerprint(source, [event.kind, event.service, event.environment, normaliseTitle(event.title)]) : `${source}:${event.fingerprint}`;
  return checkedEvent(source, {
    id,
    kind: event.kind,
    source,
    receivedAt,
    title: event.title,
    body: event.body,
    ...(event.severity === undefined ? {} : { severity: event.severity }),
    links: event.links,
    ...(event.environment === undefined ? {} : { environment: event.environment }),
    ...(event.service === undefined ? {} : { service: event.service }),
    fingerprint,
    correlationId: id,
    hops: 0,
    revision: event.revision,
    labels: event.labels,
    raw: event,
  });
}

export function parseGenericJson(source: string, body: unknown, receivedAt: string): LabelledWorkEvent[] {
  const parsed = genericJsonBodySchemaFor(body).safeParse(body);
  if (!parsed.success) throw new SourcePayloadError(source, zodIssues(parsed.error));
  return parsed.data.map((event) => toWorkEvent(source, event, receivedAt));
}

/** Push source for the neutral format. The signature is checked over the raw bytes before any parsing. */
export function createGenericJsonSource(options: GenericJsonOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: GENERIC_JSON_ID,
    handleWebhook: async (request: InboundRequest) => {
      requireHexSignature(GENERIC_JSON_ID, request, GENERIC_JSON_SIGNATURE_HEADER, options.secret, 'sha256=');
      return parseGenericJson(GENERIC_JSON_ID, parseJsonBody(GENERIC_JSON_ID, request), nowIso(now));
    },
  };
}
