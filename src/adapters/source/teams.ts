/**
 * Microsoft Teams outgoing webhook source, built only from Microsoft's published docs (read 2026-12-26):
 * - https://learn.microsoft.com/microsoftteams/platform/webhooks-and-connectors/how-to/add-outgoing-webhook
 * Teams POSTs a Bot Framework message activity when someone @mentions the webhook in a channel. It signs the raw UTF-8
 * body with HMAC-SHA256, keyed with the base64-decoded security token shown when the webhook is created, and sends
 * `Authorization: HMAC <base64>`. The answer must come within about five seconds, as `{"type":"message","text":"..."}`,
 * and is shown as a reply under the message. Fields read: `type`, `id`, `timestamp`, `text`, `from.id`, `from.role`,
 * `recipient.id`, `conversation.id`, `conversation.tenantId`, `channelData.tenant.id`, `channelData.teamsChannelId`,
 * `entities[]` of type `mention` (`mentioned.id`, `text`).
 */
import { z } from 'zod';
import type { Logger } from '../../logging/logger';
import { secretsMatch } from '../../lib/secret-compare';
import type { InboundOutcome, InboundRequest, LabelledWorkEvent, SourcePort, SourceReply } from '../../ports/source';
import { SourceAuthError, SourcePayloadError } from '../../ports/source';
import { checkedEvent, hashFingerprint, hmacBase64, nowIso, parseJsonBody, safeId, singleHeader, zodIssues } from './shared';

export const TEAMS_ID = 'teams';

/** The body's `timestamp` is signed with it, so a captured request cannot be sent again after this long. */
export const TEAMS_TOLERANCE_SECONDS = 5 * 60;

export const TENANT_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const MESSAGE_ID = /^[A-Za-z0-9:._-]{1,128}$/;
/** Bot Framework ids: `28:` is a bot or app (the webhook itself), `29:` a person. */
const BOT_ID_PREFIX = '28:';

const mentionEntitySchema = z.looseObject({ type: z.literal('mention'), text: z.string().max(400), mentioned: z.looseObject({ id: z.string().max(200) }) });

const activitySchema = z.looseObject({
  type: z.string(),
  id: z.string().regex(MESSAGE_ID),
  timestamp: z.iso.datetime({ offset: true }),
  text: z.string().max(40_000).default(''),
  from: z.looseObject({ id: z.string().max(200), role: z.string().max(40).optional() }).optional(),
  recipient: z.looseObject({ id: z.string().max(200) }).nullish(),
  conversation: z.looseObject({ id: z.string().min(1).max(400), tenantId: z.string().optional() }),
  channelData: z.looseObject({ teamsChannelId: z.string().max(200).optional(), tenant: z.looseObject({ id: z.string() }).optional() }).optional(),
  entities: z.array(z.unknown()).default([]),
});

export interface TeamsSourceOptions {
  /** The security token Teams showed when the webhook was created, base64 as given. */
  secret: string;
  /** Tenant (organisation) ids allowed to start work; a message from any other is answered and logged, never queued. */
  tenants: readonly string[];
  logger: Logger;
  now?: () => Date;
}

function verify(request: InboundRequest, key: Buffer): void {
  const header = singleHeader(request, 'authorization');
  const match = /^HMAC (\S+)$/i.exec(header?.trim() ?? '');
  if (match?.[1] === undefined) throw new SourceAuthError(TEAMS_ID, 'missing or malformed Authorization: HMAC header');
  if (!secretsMatch(match[1], hmacBase64(key, request.rawBody))) throw new SourceAuthError(TEAMS_ID, 'Authorization HMAC does not match');
}

const ENTITIES: Readonly<Record<string, string>> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Teams sends the message as HTML: the webhook's own `<at>` mention is the request itself; other tags are dropped and their text kept. */
export function plainRequestText(text: string, ownMentions: readonly string[]): string {
  const withoutOwn = ownMentions.reduce((rest, mention) => rest.split(mention).join(' '), text);
  return withoutOwn
    .replace(/<br\s*\/?>|<\/(p|div)>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|[a-z]{2,6});/g, (entity, name: string) => {
      if (name.startsWith('#x')) return String.fromCodePoint(Math.min(Number.parseInt(name.slice(2), 16), 0x10ffff));
      if (name.startsWith('#')) return String.fromCodePoint(Math.min(Number(name.slice(1)), 0x10ffff));
      return ENTITIES[name] ?? entity;
    })
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Why a signed message started nothing; read back by `reply` for the same request. */
type IgnoreReason = 'not a message' | 'tenant' | 'bot' | 'empty';

const IGNORED_TEXT: Readonly<Record<IgnoreReason, string>> = {
  'not a message': 'Nothing was queued: this is not a channel message.',
  tenant: 'Nothing was queued: this organisation is not allowed to start work here.',
  bot: 'Nothing was queued: messages from bots never start work.',
  empty: 'Nothing was queued: write the request after the mention, for example "add a greet helper".',
};

/** The answer Teams shows under the message. It names only the ticket id, never the message's own words. */
function replyFor(outcome: InboundOutcome, reason: IgnoreReason | undefined): SourceReply {
  // Always 200: Teams shows a generic error, not the text, for any other status, and documents no resend; the person resends.
  const message = (text: string): SourceReply => ({ status: 200, body: { type: 'message', text } });
  if (outcome.status === 'duplicate') return message('This message was already received; it is not queued again.');
  if (outcome.status === 'conflict') return message('Nothing was queued: this message id was already used with different content. Write it as a new message.');
  if (outcome.status === 'closed') return message('Nothing was queued: the factory cannot take this right now. Send the message again in a minute.');
  if (outcome.accepted.length > 0) return message(`Queued as ticket ${outcome.accepted.join(', ')}. The result is not posted back in this channel yet; see the factory's monitor page.`);
  if (outcome.alreadyQueued.length > 0) return message(`Already queued as ticket ${outcome.alreadyQueued.join(', ')}.`);
  return message(IGNORED_TEXT[reason ?? 'not a message']);
}

export function createTeamsSource(options: TeamsSourceOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  const key = Buffer.from(options.secret, 'base64');
  const ignored = new WeakMap<InboundRequest, IgnoreReason>();
  const ignore = (request: InboundRequest, reason: IgnoreReason): LabelledWorkEvent[] => {
    ignored.set(request, reason);
    return [];
  };
  return {
    id: TEAMS_ID,
    deliveryId: (request) => {
      const body = z.looseObject({ id: z.string().regex(MESSAGE_ID) }).safeParse(parseJsonBody(TEAMS_ID, request));
      return body.success ? body.data.id : undefined;
    },
    reply: (request, outcome) => replyFor(outcome, ignored.get(request)),
    handleWebhook: async (request): Promise<LabelledWorkEvent[]> => {
      verify(request, key);
      const body = parseJsonBody(TEAMS_ID, request);
      const parsed = activitySchema.safeParse(body);
      if (!parsed.success) throw new SourcePayloadError(TEAMS_ID, zodIssues(parsed.error));
      const activity = parsed.data;
      if (Math.abs(now().getTime() - Date.parse(activity.timestamp)) > TEAMS_TOLERANCE_SECONDS * 1000) throw new SourceAuthError(TEAMS_ID, 'timestamp is outside the tolerance window');
      if (activity.type !== 'message') return ignore(request, 'not a message');
      const tenant = activity.channelData?.tenant?.id ?? activity.conversation.tenantId;
      if (tenant === undefined || !TENANT_ID.test(tenant)) throw new SourcePayloadError(TEAMS_ID, ['channelData.tenant.id: missing or not a tenant id']);
      if (!options.tenants.some((allowed) => allowed.toLowerCase() === tenant.toLowerCase())) {
        options.logger.warn({ source: TEAMS_ID, tenantId: tenant, fix: 'add the id to CHAT_ALLOWED_TENANTS if this organisation may start work' }, 'chat event ignored: the tenant is not in CHAT_ALLOWED_TENANTS');
        return ignore(request, 'tenant');
      }
      // Loop guard: a message from a bot or app, or with no sender, never starts work.
      if (activity.from === undefined || activity.from.role === 'bot' || activity.from.id.startsWith(BOT_ID_PREFIX)) return ignore(request, 'bot');
      const ownId = activity.recipient?.id;
      const ownMentions = activity.entities
        .map((entity) => mentionEntitySchema.safeParse(entity))
        .flatMap((entity) => (entity.success && (ownId === undefined ? entity.data.mentioned.id.startsWith(BOT_ID_PREFIX) : entity.data.mentioned.id === ownId) ? [entity.data.text] : []));
      const text = plainRequestText(activity.text, ownMentions);
      if (text === '') return ignore(request, 'empty');
      const channel = activity.channelData?.teamsChannelId;
      return [
        checkedEvent(TEAMS_ID, {
          id: `${TEAMS_ID}:${safeId(activity.id)}`,
          kind: 'ticket',
          source: TEAMS_ID,
          receivedAt: nowIso(now),
          title: (text.split('\n')[0] ?? '').slice(0, 120),
          body: text,
          links: [],
          fingerprint: hashFingerprint(TEAMS_ID, [tenant, activity.conversation.id, activity.id]),
          correlationId: `${TEAMS_ID}:${safeId(activity.conversation.id)}`,
          hops: 0,
          revision: 0,
          labels: channel === undefined ? [] : [`channel:${safeId(channel)}`],
          raw: body,
        }),
      ];
    },
  };
}
