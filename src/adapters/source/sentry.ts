/**
 * Sentry issue-alert webhook source, built only from Sentry's published docs (read 2026-10-22):
 * - Issue alert payload: https://docs.sentry.io/organization/integrations/integration-platform/webhooks/issue-alerts/
 * - Headers and signature: https://docs.sentry.io/organization/integrations/integration-platform/webhooks/
 * - Event `level` and `environment` values: https://develop.sentry.dev/sdk/data-model/event-payloads/
 * The docs sign the JSON body with HMAC-SHA256 (hex) in `Sentry-Hook-Signature`; we sign the raw bytes, which is
 * the body as sent. Only `Sentry-Hook-Resource: event_alert` with `action: triggered` is handled.
 * Fields read: `data.event.{event_id,issue_id,title,level,culprit,web_url,environment}`, `data.triggered_rule`.
 */
import { z } from 'zod';
import type { InboundRequest, LabelledWorkEvent, SourcePort } from '../../ports/source';
import { SourcePayloadError } from '../../ports/source';
import type { Severity } from '../../ports/work-event';
import { checkedEvent, nowIso, parseJsonBody, requireHexSignature, safeId, singleHeader, zodIssues } from './shared';

export const SENTRY_ID = 'sentry';

/** Sentry's documented levels mapped onto ours; `debug` carries no urgency, so it joins `info`. */
export const LEVEL_TO_SEVERITY: Record<string, Severity> = { fatal: 'critical', error: 'high', warning: 'medium', info: 'info', debug: 'info' };

const eventAlertSchema = z.looseObject({
  action: z.literal('triggered'),
  data: z.looseObject({
    event: z.looseObject({
      event_id: z.string().min(1).max(64),
      issue_id: z.string().min(1).max(64),
      title: z.string().min(1).max(1000),
      level: z.string().optional(),
      culprit: z.string().max(1000).nullable().optional(),
      web_url: z.url().optional(),
      environment: z.string().max(100).optional(),
    }),
    triggered_rule: z.string().max(500).optional(),
  }),
});

export interface SentryOptions {
  /** The integration's client secret. */
  secret: string;
  now?: () => Date;
}

export function createSentrySource(options: SentryOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: SENTRY_ID,
    handleWebhook: async (request: InboundRequest): Promise<LabelledWorkEvent[]> => {
      requireHexSignature(SENTRY_ID, request, 'sentry-hook-signature', options.secret, '');
      if (singleHeader(request, 'sentry-hook-resource') !== 'event_alert') return [];
      const parsed = eventAlertSchema.safeParse(parseJsonBody(SENTRY_ID, request));
      if (!parsed.success) throw new SourcePayloadError(SENTRY_ID, zodIssues(parsed.error));
      const { event, triggered_rule: rule } = parsed.data.data;
      const severity = event.level === undefined ? undefined : LEVEL_TO_SEVERITY[event.level];
      const issueKey = safeId(event.issue_id);
      const body = [event.culprit ? `Culprit: ${event.culprit}` : '', rule ? `Alert rule: ${rule}` : ''].filter((line) => line.length > 0).join('\n');
      return [
        checkedEvent(SENTRY_ID, {
          id: `${SENTRY_ID}:${safeId(event.event_id)}`,
          kind: 'defect',
          source: SENTRY_ID,
          receivedAt: nowIso(now),
          title: event.title,
          body,
          ...(severity === undefined ? {} : { severity }),
          links: event.web_url === undefined ? [] : [{ rel: 'origin', url: event.web_url }],
          ...(event.environment === undefined ? {} : { environment: event.environment }),
          fingerprint: `${SENTRY_ID}:issue:${issueKey}`,
          correlationId: `${SENTRY_ID}:issue:${issueKey}`,
          hops: 0,
          revision: 0,
          labels: event.level === undefined ? [] : [`level:${event.level.slice(0, 40)}`],
          raw: parsed.data,
        }),
      ];
    },
  };
}
