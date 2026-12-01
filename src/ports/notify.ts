/** Outbound notice port: chat channel, email or log sink. It reports; it never decides anything. */
export type NotifyLevel = 'info' | 'action_needed' | 'warning';

export interface Notification {
  level: NotifyLevel;
  /** Logical channel name from config; the adapter maps it to a real room or address. */
  channel: string;
  subject: string;
  /** Already redacted text. Adapters must not add event data of their own. */
  body: string;
  correlationId: string;
  /** Where a human goes to act, for example a gate review page. */
  actionUrl?: string;
}

export interface NotifyResult {
  provider: string;
  delivered: boolean;
  /** Provider message id, when it returns one. */
  messageId?: string;
}

export interface NotifyPort {
  readonly id: string;
  send(notification: Notification, signal?: AbortSignal): Promise<NotifyResult>;
}
