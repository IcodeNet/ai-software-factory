import { createHmac } from 'node:crypto';
import { secretsMatch } from '../lib/secret-compare';
import { z } from 'zod';
import { selectTemplate, type TemplateSet } from '../templates/load';
import { ACCEPTANCE_CRITERIA_FIELD, validate } from '../templates/validate';
import type { WorkItem } from '../ports/work-item';
import { boardsOriginOf } from '../adapters/ticket/azure-devops-boards';
import { jiraOriginOf } from '../adapters/ticket/jira';
import { WRITE_BACK_LEAD } from './job-result';

export const TICKET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MAX_FIELD_CHARS = 20_000;

/** Header names compared in lower case, as Node delivers them. */
export const SIGNATURE_HEADERS = ['x-hub-signature-256', 'x-hub-signature'] as const;
export const TOKEN_HEADER = 'x-factory-token';

export function signBody(rawBody: Buffer, secret: string): string {
  return `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`;
}

type Headers = Record<string, string | string[] | undefined>;

/**
 * Jira Cloud signs the raw body with HMAC-SHA256 (X-Hub-Signature). Azure DevOps service hooks cannot sign,
 * so they send the shared secret in a custom X-Factory-Token header instead. Either one is accepted.
 */
export function isAuthentic(rawBody: Buffer | undefined, headers: Headers, secret: string): boolean {
  if (!rawBody) return false;
  const expected = signBody(rawBody, secret);
  for (const name of SIGNATURE_HEADERS) {
    const value = headers[name];
    if (typeof value === 'string' && secretsMatch(value.trim().toLowerCase(), expected)) return true;
  }
  const token = headers[TOKEN_HEADER];
  return typeof token === 'string' && secretsMatch(token, secret);
}

/**
 * The header each sender documents as the same across its own retries (read 2026-10-22, URLs in ADR 0023):
 * Jira `X-Atlassian-Webhook-Identifier` (retry policy section), GitHub `X-GitHub-Delivery`, incident.io
 * `webhook-id` (Svix: "the same when the same webhook is being resent"), Sentry `Request-ID`. Azure DevOps
 * documents no delivery header, so it has no entry and is never deduped here.
 */
export const DELIVERY_ID_HEADERS: Readonly<Record<string, string>> = {
  jira: 'x-atlassian-webhook-identifier',
  'github-issues': 'x-github-delivery',
  'incident-io': 'webhook-id',
  sentry: 'request-id',
};

const SIGNED_TIMESTAMP_HEADERS: Readonly<Record<string, string>> = { 'incident-io': 'webhook-timestamp', slack: 'x-slack-request-timestamp' };

const DELIVERY_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;

/** A repeated or oddly shaped header is ignored, so the request is handled as if it carried no id. */
export function deliveryIdOf(source: string, headers: Headers): string | undefined {
  const name = DELIVERY_ID_HEADERS[source];
  const value = name === undefined ? undefined : headers[name];
  return typeof value === 'string' && DELIVERY_ID_PATTERN.test(value.trim()) ? value.trim() : undefined;
}

/**
 * Send time in epoch milliseconds, only where the sender's signature covers it; undefined otherwise. incident.io
 * signs `webhook-timestamp` with the body and Slack signs `x-slack-request-timestamp`. Sentry's timestamp header is not signed,
 * and Jira's body `timestamp` is the event time, kept the same on retries. Call only after the signature passed.
 */
export function signedTimestampMs(source: string, headers: Headers): number | undefined {
  const name = SIGNED_TIMESTAMP_HEADERS[source];
  const value = name === undefined ? undefined : headers[name];
  return typeof value === 'string' && /^\d{1,12}$/.test(value) ? Number(value) * 1000 : undefined;
}

const adfNodeSchema: z.ZodType<{ text?: string; content?: unknown[] }> = z.looseObject({
  text: z.string().optional(),
  content: z.array(z.unknown()).optional(),
});

/** Jira Cloud v3 sends descriptions as Atlassian Document Format; only the text nodes matter here. */
export function richTextToPlain(value: unknown): string {
  if (typeof value === 'string') return value;
  const node = adfNodeSchema.safeParse(value);
  if (!node.success) return '';
  const own = node.data.text ?? '';
  const children = (node.data.content ?? []).map(richTextToPlain).filter((text) => text.length > 0);
  return [own, ...children].filter((text) => text.length > 0).join(own ? '' : '\n');
}

const textField = z.unknown().transform((value) => richTextToPlain(value).slice(0, MAX_FIELD_CHARS));

/** A bad type name is dropped rather than failing the parse; it only picks a template. */
const typeName = z.string().min(1).max(100).optional().catch(undefined);

const jiraSchema = z.object({
  comment: z.looseObject({ body: z.unknown() }).optional().catch(undefined),
  issue: z.object({
    key: z.string().regex(TICKET_ID_PATTERN),
    self: z.unknown().optional(),
    fields: z.looseObject({
      summary: z.string().min(1).max(1000),
      description: textField.optional(),
      issuetype: z.looseObject({ name: typeName }).optional().catch(undefined),
    }),
  }),
});

const adoFieldsSchema = z.looseObject({
  'System.Title': z.string().min(1).max(1000),
  'System.Description': textField.optional(),
  'Microsoft.VSTS.Common.AcceptanceCriteria': textField.optional(),
  'System.WorkItemType': typeName,
});

const adoSchema = z.object({
  resource: z.object({
    id: z.union([z.number(), z.string()]).optional(),
    workItemId: z.union([z.number(), z.string()]).optional(),
    url: z.unknown().optional(),
    fields: z.unknown().optional(),
    revision: z.object({ fields: z.unknown() }).optional(),
  }),
});

/** `workItemType` is the tracker's own type name (for example `Bug`), used only to pick a ticket template. */
export type ParseResult = { ok: true; item: WorkItem; workItemType?: string } | { ok: false; error: string; echo?: true };

const ECHO: ParseResult = { ok: false, error: 'the tracker sent back the factory\'s own comment', echo: true };

/**
 * The tracker's notice of a comment the factory itself posted; running it again would loop. Only an entry that starts
 * with the lead (after any opening HTML tags) counts, so a person quoting it mid-comment is still handled; a person's
 * comment that starts with it is ignored on purpose.
 */
function isOwnComment(text: unknown): boolean {
  return typeof text === 'string' && text.replace(/^(?:\s|<[^<>]{0,200}>)*/, '').startsWith(WRITE_BACK_LEAD);
}

const historySchema = z.looseObject({ 'System.History': z.union([z.string(), z.looseObject({ newValue: z.string() })]) });

function addedHistory(fields: unknown): string | undefined {
  const parsed = historySchema.safeParse(fields);
  if (!parsed.success) return undefined;
  const history = parsed.data['System.History'];
  return typeof history === 'string' ? history : history.newValue;
}

function parsed(item: WorkItem, workItemType: string | undefined): ParseResult {
  return workItemType === undefined ? { ok: true, item } : { ok: true, item, workItemType };
}

/** Accepts a Jira issue event or an Azure DevOps work item event; anything else is rejected with a reason. */
export function parseWorkItem(body: unknown): ParseResult {
  const jira = jiraSchema.safeParse(body);
  if (jira.success) {
    if (isOwnComment(richTextToPlain(jira.data.comment?.body))) return ECHO;
    const { key, fields, self } = jira.data.issue;
    const origin = jiraOriginOf(self, key);
    return parsed({ id: key, title: fields.summary, description: fields.description ?? '', acceptanceCriteria: '', ...(origin === undefined ? {} : { origin }) }, fields.issuetype?.name);
  }
  const ado = adoSchema.safeParse(body);
  if (ado.success) {
    const { resource } = ado.data;
    if (isOwnComment(addedHistory(resource.fields))) return ECHO;
    const rawId = String(resource.workItemId ?? resource.id ?? '');
    const origin = boardsOriginOf(resource.url, rawId);
    const fields = adoFieldsSchema.safeParse(resource.revision?.fields ?? resource.fields);
    if (!TICKET_ID_PATTERN.test(rawId)) return { ok: false, error: 'resource.id or resource.workItemId is missing or invalid' };
    if (!fields.success) return { ok: false, error: 'resource fields are missing System.Title' };
    return parsed(
      {
        id: `ADO-${rawId}`,
        title: fields.data['System.Title'],
        description: fields.data['System.Description'] ?? '',
        acceptanceCriteria: fields.data['Microsoft.VSTS.Common.AcceptanceCriteria'] ?? '',
        ...(origin === undefined ? {} : { origin }),
      },
      fields.data['System.WorkItemType'],
    );
  }
  return { ok: false, error: 'payload is neither a Jira issue event nor an Azure DevOps work item event' };
}

export type TemplateCheckResult = { ok: true; item: WorkItem } | { ok: false; error: string; missing: string[]; unclear: string[] };

/**
 * Runs the matching ticket template over a parsed work item. The template reads the tracker's criteria field
 * first and the body's marked section second; Jira has no criteria field, so this is how a Jira item gets any.
 */
export function checkAgainstTemplate(item: WorkItem, workItemType: string | undefined, templates: TemplateSet): TemplateCheckResult {
  const template = selectTemplate(templates, workItemType);
  if (!template) return { ok: true, item };
  const result = validate(item, template, workItemType);
  if (!result.ok) return { ok: false, error: `work item does not match the ${template.kind} template`, missing: result.missing, unclear: result.unclear };
  return { ok: true, item: { ...item, acceptanceCriteria: result.fields[ACCEPTANCE_CRITERIA_FIELD] ?? item.acceptanceCriteria } };
}
