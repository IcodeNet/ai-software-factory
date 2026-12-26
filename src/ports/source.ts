import type { WorkEvent } from './work-event';

/** The parts of an HTTP request a source needs. The raw body is kept because signatures cover the exact bytes. */
export interface InboundRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
  /** Path the webhook arrived on, for adapters that serve several routes. */
  path: string;
}

/** Pull-mode window. `from` and `to` are ISO-8601 times; `project` must be on the allow-list. */
export interface CollectQuery {
  project: string;
  from: string;
  to: string;
}

/** Tags the source supplied, kept beside the event so routing rules can match them. Never read from `raw`. */
export type LabelledWorkEvent = WorkEvent & { labels?: string[] };

/** What the `/sources/:id` route did with an accepted request, for a source that shapes its own answer. */
export type InboundOutcome =
  | { status: 'queued'; accepted: string[]; alreadyQueued: string[] }
  | { status: 'duplicate' }
  | { status: 'conflict' }
  | { status: 'closed' };

/** An answer the sender shows to a person (a chat reply); the route sends it as JSON with this status. */
export interface SourceReply {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Turns one vendor's input into WorkEvents. handleWebhook checks authenticity before it parses anything
 * and throws SourceAuthError when the check fails. A payload the source does not care about returns [].
 */
export interface SourcePort {
  readonly id: string;
  handleWebhook(request: InboundRequest): Promise<LabelledWorkEvent[]>;
  /** Pull mode, for sources with no webhooks (chat exports, mailboxes). Omitted when a source is push only. */
  collect?(query: CollectQuery, signal?: AbortSignal): Promise<LabelledWorkEvent[]>;
  /** A signed set-up request the sender expects echoed (a URL check): the JSON answer, or undefined for any other request. */
  handshake?(request: InboundRequest): Promise<Record<string, string> | undefined>;
  /** For senders whose retry id is in the body, not a header. Called only after handleWebhook accepted the request. */
  deliveryId?(request: InboundRequest): string | undefined;
  /** For senders that show the HTTP answer to the person who wrote (a chat reply). Called only after handleWebhook accepted the request. */
  reply?(request: InboundRequest, outcome: InboundOutcome): SourceReply;
}

/** Signature, token or allow-list check failed. The gateway answers 401 and never logs the body. */
export class SourceAuthError extends Error {
  constructor(
    readonly source: string,
    reason: string,
  ) {
    super(`source ${source} rejected the request: ${reason}`);
    this.name = 'SourceAuthError';
  }
}

/** The request was authentic but its body is not a shape this source accepts. The gateway answers 400. */
export class SourcePayloadError extends Error {
  constructor(
    readonly source: string,
    readonly issues: string[],
  ) {
    super(`source ${source} could not read the payload: ${issues.join('; ')}`);
    this.name = 'SourcePayloadError';
  }
}
