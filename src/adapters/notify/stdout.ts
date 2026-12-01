import { redactText } from '../../events/redact';
import type { Notification, NotifyPort, NotifyResult } from '../../ports/notify';

export const STDOUT_NOTIFY_ID = 'stdout';

export interface LineWriter {
  write(line: string): unknown;
}

/** One JSON line per notice. Good for containers, where stdout is already collected. */
export class StdoutNotifyAdapter implements NotifyPort {
  readonly id = STDOUT_NOTIFY_ID;
  private count = 0;

  constructor(private readonly out: LineWriter = process.stdout) {}

  async send(notification: Notification): Promise<NotifyResult> {
    this.count += 1;
    const messageId = `notice-${this.count}`;
    const record = { op: 'notify', messageId, level: notification.level, channel: notification.channel, subject: redactText(notification.subject), body: redactText(notification.body), correlationId: notification.correlationId, ...(notification.actionUrl ? { actionUrl: notification.actionUrl } : {}) };
    this.out.write(`${JSON.stringify(record)}\n`);
    return { provider: this.id, delivered: true, messageId };
  }
}
