/**
 * Slack Events API source and thread reply, built only from Slack's published docs (read 2026-12-25):
 * - Signing: https://api.slack.com/authentication/verifying-requests-from-slack
 * - Envelope, retries and `event_id`: https://api.slack.com/apis/events-api
 * - `url_verification`: https://api.slack.com/events/url_verification; `app_mention`: https://api.slack.com/events/app_mention
 * - Reply: https://api.slack.com/methods/chat.postMessage
 * Signed content is `v0:<X-Slack-Request-Timestamp>:<raw body>`, hex HMAC-SHA256 keyed with the signing secret, sent as
 * `v0=<hex>` in `X-Slack-Signature`. Fields read: `type`, `challenge`, `event_id`, `team_id`, `authorizations[].user_id` and `is_bot`,
 * `event.type`, `event.user`, `event.bot_id`, `event.subtype`, `event.text`, `event.channel`, `event.ts`, `event.thread_ts`.
 */
import { z } from 'zod';
import { describeCallFailure, type FetchLike } from '../../lib/http';
import type { Logger } from '../../logging/logger';
import { secretsMatch } from '../../lib/secret-compare';
import type { InboundRequest, LabelledWorkEvent, SourcePort } from '../../ports/source';
import { SourceAuthError, SourcePayloadError } from '../../ports/source';
import { TicketUnavailableError, type TicketPort } from '../../ports/ticket';
import type { WorkEvent } from '../../ports/work-event';
import { checkedEvent, hashFingerprint, hmacHex, nowIso, parseJsonBody, safeId, singleHeader, zodIssues } from './shared';

export const SLACK_ID = 'slack';

/** Slack's own guidance: refuse a request whose timestamp is more than five minutes from now. */
export const SLACK_TOLERANCE_SECONDS = 5 * 60;

/** The only address a reply is ever sent to; nothing from a message can change it. */
export const SLACK_POST_URL = 'https://slack.com/api/chat.postMessage';

const CHANNEL = /^[CGD][A-Z0-9]{2,30}$/;
const TS = /^\d{10}\.\d{6}$/;
/** The thread is kept as a link on the event, so it survives a restart; only this exact shape is read back. */
const THREAD_LINK = /^https:\/\/slack\.com\/archives\/([CGD][A-Z0-9]{2,30})\/p(\d{10})(\d{6})$/;

const mentionSchema = z.looseObject({
  type: z.literal('app_mention'),
  user: z.string().max(40).optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
  text: z.string().max(40_000),
  channel: z.string().regex(CHANNEL),
  ts: z.string().regex(TS),
  thread_ts: z.string().regex(TS).optional(),
});

const EVENT_ID = /^[A-Za-z0-9]{1,64}$/;
export const WORKSPACE_ID = /^[TE][A-Z0-9]{2,30}$/;

/** Read only for a callback that carries an `app_mention`; a bad id there is a 400, not a silent skip. */
const callbackSchema = z.looseObject({
  event_id: z.string().regex(EVENT_ID),
  team_id: z.string().regex(WORKSPACE_ID),
  authorizations: z.array(z.looseObject({ user_id: z.string().max(40), is_bot: z.boolean().optional() })).default([]),
});

const envelopeSchema = z.looseObject({ type: z.string(), event: z.looseObject({ type: z.string() }).optional() });

export interface SlackSourceOptions {
  secret: string;
  /** Workspace (team) ids allowed to start work; an event from any other is ignored and logged. */
  workspaces: readonly string[];
  logger: Logger;
  now?: () => Date;
}

function verify(request: InboundRequest, secret: string, now: () => Date): void {
  const timestamp = singleHeader(request, 'x-slack-request-timestamp');
  const signature = singleHeader(request, 'x-slack-signature');
  if (timestamp === undefined || signature === undefined) throw new SourceAuthError(SLACK_ID, 'missing X-Slack-Request-Timestamp or X-Slack-Signature header');
  if (!/^\d{1,12}$/.test(timestamp)) throw new SourceAuthError(SLACK_ID, 'X-Slack-Request-Timestamp is not a number');
  if (Math.abs(now().getTime() / 1000 - Number(timestamp)) > SLACK_TOLERANCE_SECONDS) throw new SourceAuthError(SLACK_ID, 'X-Slack-Request-Timestamp is outside the tolerance window');
  const expected = `v0=${hmacHex(secret, Buffer.concat([Buffer.from(`v0:${timestamp}:`, 'utf8'), request.rawBody]))}`;
  if (!secretsMatch(signature.trim().toLowerCase(), expected)) throw new SourceAuthError(SLACK_ID, 'X-Slack-Signature does not match');
}

/** `<@BOT>` and `<@BOT|name>` for the app's own user are the request itself; mentions of people are kept. */
function withoutOwnMentions(text: string, ownUsers: ReadonlySet<string>): string {
  return text.replace(/<@([A-Z0-9]+)(\|[^>]*)?>/g, (mention, user: string) => (ownUsers.has(user) ? '' : mention)).replace(/[ \t]{2,}/g, ' ').trim();
}

export function createSlackSource(options: SlackSourceOptions): SourcePort {
  const now = options.now ?? (() => new Date());
  return {
    id: SLACK_ID,
    handshake: async (request) => {
      verify(request, options.secret, now);
      const body = z.looseObject({ type: z.literal('url_verification'), challenge: z.string().min(1).max(200) }).safeParse(parseJsonBody(SLACK_ID, request));
      return body.success ? { challenge: body.data.challenge } : undefined;
    },
    deliveryId: (request) => {
      const body = z.looseObject({ event_id: z.string().regex(EVENT_ID) }).safeParse(parseJsonBody(SLACK_ID, request));
      return body.success ? body.data.event_id : undefined;
    },
    handleWebhook: async (request): Promise<LabelledWorkEvent[]> => {
      verify(request, options.secret, now);
      const body = parseJsonBody(SLACK_ID, request);
      const outer = envelopeSchema.safeParse(body);
      if (!outer.success || outer.data.type !== 'event_callback' || outer.data.event?.type !== 'app_mention') return [];
      const envelope = callbackSchema.safeParse(body);
      if (!envelope.success) throw new SourcePayloadError(SLACK_ID, zodIssues(envelope.error));
      if (!options.workspaces.includes(envelope.data.team_id)) {
        // Ignored with a 2xx: a refusal would make Slack retry, and repeated failures can pause the app's events for every workspace.
        options.logger.warn({ source: SLACK_ID, teamId: envelope.data.team_id, fix: 'add the id to CHAT_ALLOWED_WORKSPACES if this workspace may start work' }, 'chat event ignored: the workspace is not in CHAT_ALLOWED_WORKSPACES');
        return [];
      }
      const parsed = mentionSchema.safeParse(outer.data.event);
      if (!parsed.success) throw new SourcePayloadError(SLACK_ID, zodIssues(parsed.error));
      const mention = parsed.data;
      const ownUsers = new Set(envelope.data.authorizations.filter((entry) => entry.is_bot === true).map((entry) => entry.user_id));
      // Loop guard: a bot's post, an edit or a message from the app's own bot user never starts work.
      if (mention.bot_id !== undefined || mention.subtype !== undefined || mention.user === undefined || ownUsers.has(mention.user)) return [];
      const text = withoutOwnMentions(mention.text, ownUsers);
      if (text === '') return [];
      const thread = mention.thread_ts ?? mention.ts;
      const threadKey = `${mention.channel}:${thread}`;
      return [
        checkedEvent(SLACK_ID, {
          id: `${SLACK_ID}:${safeId(envelope.data.event_id)}`,
          kind: 'ticket',
          source: SLACK_ID,
          receivedAt: nowIso(now),
          title: (text.split('\n')[0] ?? '').slice(0, 120),
          body: text,
          links: [{ rel: 'origin', url: `https://slack.com/archives/${mention.channel}/p${thread.replace('.', '')}` }],
          fingerprint: hashFingerprint(SLACK_ID, [envelope.data.team_id, mention.channel, mention.ts]),
          correlationId: `${SLACK_ID}:${safeId(threadKey)}`,
          hops: 0,
          revision: 0,
          labels: [`channel:${mention.channel}`],
          raw: body,
        }),
      ];
    },
  };
}

/** `<channel>/<thread ts>` for a ticket this source made, read only from its own thread link; undefined for anything else. */
export function slackThreadRefOf(event: Pick<WorkEvent, 'kind' | 'source' | 'links'>): string | undefined {
  if (event.kind !== 'ticket' || event.source !== SLACK_ID) return undefined;
  const origins = event.links.filter((link) => link.rel === 'origin');
  const match = origins.length === 1 ? THREAD_LINK.exec(origins[0]?.url ?? '') : null;
  return match === null ? undefined : `${match[1]}/${match[2]}.${match[3]}`;
}

/** Slack reads `&`, `<` and `>` as markup, so escaping them keeps a branch name from turning into `<!channel>`. */
function plainText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

const postAnswerSchema = z.looseObject({ ok: z.boolean(), ts: z.string().optional(), error: z.string().optional() });

/** Posts in the thread the ticket came from with a bot token. Only `comment` is used; the ref is checked again here. */
export function createSlackThreadReply(options: { token: string; fetchImpl?: FetchLike; timeoutMs?: number }): Pick<TicketPort, 'id' | 'comment'> {
  return {
    id: SLACK_ID,
    comment: async (ref, text) => {
      const [channel, threadTs] = ref.split('/');
      if (channel === undefined || threadTs === undefined || !CHANNEL.test(channel) || !TS.test(threadTs)) throw new TicketUnavailableError(SLACK_ID, 'not a thread this source made');
      let response: Response;
      try {
        response = await (options.fetchImpl ?? fetch)(SLACK_POST_URL, {
          method: 'POST',
          headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json; charset=utf-8' },
          body: JSON.stringify({ channel, thread_ts: threadTs, text: plainText(text), unfurl_links: false, unfurl_media: false }),
          signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
        });
      } catch (error) {
        throw new TicketUnavailableError(SLACK_ID, describeCallFailure(error));
      }
      const answer = postAnswerSchema.safeParse(await response.json().catch(() => undefined));
      if (!response.ok || !answer.success || !answer.data.ok) {
        const code = answer.success && /^[a-z_]{1,60}$/.test(answer.data.error ?? '') ? answer.data.error : 'unreadable answer';
        throw new TicketUnavailableError(SLACK_ID, `chat.postMessage refused: ${code}`, response.status);
      }
      return { commentId: answer.data.ts ?? threadTs };
    },
  };
}
