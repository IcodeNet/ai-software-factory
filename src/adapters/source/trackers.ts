/**
 * Tracker sources that reuse the existing, tested parser in `src/gateway/webhook.ts` (left unchanged) and add
 * the authenticity check each vendor documents (read 2026-10-22):
 * - Jira Cloud signs the raw body: `X-Hub-Signature: sha256=<hex>` (WebSub style).
 *   https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks
 * - Azure DevOps service hooks cannot sign; they support basic authentication over HTTPS. We accept Basic auth
 *   whose password is the secret, or the shared secret in `x-factory-token`, as the existing route does.
 *   https://learn.microsoft.com/en-us/azure/devops/service-hooks/services/webhooks
 *   Payload sample: https://learn.microsoft.com/en-us/azure/devops/service-hooks/events#workitem.created
 */
import { parseWorkItem } from '../../gateway/webhook';
import type { InboundRequest, LabelledWorkEvent, SourcePort } from '../../ports/source';
import { SourceAuthError, SourcePayloadError } from '../../ports/source';
import { checkedEvent, nowIso, parseJsonBody, requireHexSignature, safeId, singleHeader } from './shared';
import { secretsMatch } from '../../lib/secret-compare';

export const JIRA_ID = 'jira';
export const AZURE_DEVOPS_BOARDS_ID = 'azure-devops-boards';

/** Tracker type names that mean a reported fault rather than planned work. */
const DEFECT_TYPES = new Set(['bug', 'defect']);

export interface TrackerSourceOptions {
  secret: string;
  now?: () => Date;
}

function trackerEvent(source: string, request: InboundRequest, now: () => Date, wantAdo: boolean): LabelledWorkEvent[] {
  const body = parseJsonBody(source, request);
  const parsed = parseWorkItem(body);
  if (!parsed.ok && parsed.echo) return [];
  if (!parsed.ok) throw new SourcePayloadError(source, [parsed.error]);
  const isAdo = parsed.item.id.startsWith('ADO-');
  if (isAdo !== wantAdo) throw new SourcePayloadError(source, [`payload is not a ${source} event`]);
  const { item, workItemType } = parsed;
  const key = safeId(item.id);
  const isDefect = workItemType !== undefined && DEFECT_TYPES.has(workItemType.toLowerCase());
  const description = item.acceptanceCriteria ? `${item.description}\n\nAcceptance criteria:\n${item.acceptanceCriteria}` : item.description;
  return [
    checkedEvent(source, {
      id: `${source}:${key}`,
      kind: isDefect ? 'defect' : 'ticket',
      source,
      receivedAt: nowIso(now),
      title: item.title,
      body: description.slice(0, 100_000),
      links: item.origin === undefined ? [] : [{ rel: 'origin', url: item.origin }],
      fingerprint: `${source}:${key}`,
      correlationId: `${source}:${key}`,
      hops: 0,
      revision: 0,
      labels: workItemType === undefined ? [] : [`type:${workItemType.toLowerCase().slice(0, 45)}`],
      raw: body,
    }),
  ];
}

export function createJiraSource(options: TrackerSourceOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: JIRA_ID,
    handleWebhook: async (request) => {
      requireHexSignature(JIRA_ID, request, 'x-hub-signature', options.secret, 'sha256=');
      return trackerEvent(JIRA_ID, request, now, false);
    },
  };
}

function basicPassword(header: string | undefined): string | undefined {
  const match = header === undefined ? null : /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim());
  if (!match?.[1]) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  return colon < 0 ? undefined : decoded.slice(colon + 1);
}

export function createAzureDevOpsBoardsSource(options: TrackerSourceOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: AZURE_DEVOPS_BOARDS_ID,
    handleWebhook: async (request) => {
      const password = basicPassword(singleHeader(request, 'authorization'));
      const token = singleHeader(request, 'x-factory-token');
      const authentic = (password !== undefined && secretsMatch(password, options.secret)) || (token !== undefined && secretsMatch(token, options.secret));
      if (!authentic) throw new SourceAuthError(AZURE_DEVOPS_BOARDS_ID, 'missing or wrong basic auth password or x-factory-token');
      return trackerEvent(AZURE_DEVOPS_BOARDS_ID, request, now, true);
    },
  };
}
