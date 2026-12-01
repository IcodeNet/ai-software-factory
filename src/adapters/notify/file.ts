import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { redactText } from '../../events/redact';
import type { Notification, NotifyPort, NotifyResult } from '../../ports/notify';

export const FILE_NOTIFY_ID = 'file';

/** Channel names become folder names, so only a narrow set is allowed. */
const CHANNEL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export interface FileNotifyOptions {
  dir: string;
  now?: () => Date;
  newId?: () => string;
}

/** The free default: one markdown file per notice under `<dir>/<channel>/`. Text is redacted again as a safety net. */
export class FileNotifyAdapter implements NotifyPort {
  readonly id = FILE_NOTIFY_ID;
  private readonly dir: string;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(options: FileNotifyOptions) {
    this.dir = path.resolve(options.dir);
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => randomUUID().slice(0, 8));
  }

  async send(notification: Notification): Promise<NotifyResult> {
    if (!CHANNEL_PATTERN.test(notification.channel)) return { provider: this.id, delivered: false };
    const folder = path.join(this.dir, notification.channel);
    fs.mkdirSync(folder, { recursive: true });
    const at = this.now().toISOString();
    const messageId = `${at.replace(/[:.]/g, '-')}-${this.newId()}`;
    const lines = [
      `# ${redactText(notification.subject)}`,
      `- **Level:** ${notification.level}`,
      `- **Correlation:** ${notification.correlationId}`,
      `- **At:** ${at}`,
      ...(notification.actionUrl ? [`- **Act here:** ${notification.actionUrl}`] : []),
      '',
      redactText(notification.body),
    ];
    fs.writeFileSync(path.join(folder, `${messageId}.md`), `${lines.join('\n')}\n`);
    return { provider: this.id, delivered: true, messageId };
  }
}
