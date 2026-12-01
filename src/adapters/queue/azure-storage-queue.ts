import type { CommandRunner } from '../../lib/run-command';
import type { QueueMessage, QueuePort } from '../../ports/queue';

export interface AzureStorageQueueSettings {
  accountName: string;
  queueName: string;
  /** `az storage` reads this if no key/connection-string is given; the container's managed identity. */
  authMode: 'login' | 'key';
  accountKey?: string;
  timeoutMs: number;
}

/**
 * Drives `az storage message` as a child process, the same pattern src/vcs/pull-request.ts uses for `az` /
 * `gh` -- one more CLI call, not a new SDK dependency. A message id carries both the Storage queue message id
 * and its pop receipt (the token that proves this receive() call is the one allowed to delete or extend it),
 * joined with `|`, because delete() needs both and QueuePort only has room for one string.
 */
export class AzureStorageQueueAdapter implements QueuePort {
  constructor(
    private readonly run: CommandRunner,
    private readonly settings: AzureStorageQueueSettings,
  ) {}

  private args(...rest: string[]): string[] {
    const { accountName, queueName, authMode } = this.settings;
    return ['storage', 'message', ...rest, '--account-name', accountName, '--queue-name', queueName, '--auth-mode', authMode, '-o', 'json'];
  }

  async send(body: string): Promise<string> {
    const result = await this.run('az', this.args('put', '--content', body), { cwd: '/', timeoutMs: this.settings.timeoutMs });
    if (result.exitCode !== 0) throw new Error(`az storage message put failed: ${result.stderr.trim()}`);
    return JSON.parse(result.stdout).messageId as string;
  }

  async receive(max: number, visibilityTimeoutMs: number): Promise<QueueMessage[]> {
    const args = this.args('get', '--num-messages', String(max), '--visibility-timeout', String(Math.ceil(visibilityTimeoutMs / 1000)));
    const result = await this.run('az', args, { cwd: '/', timeoutMs: this.settings.timeoutMs });
    if (result.exitCode !== 0) throw new Error(`az storage message get failed: ${result.stderr.trim()}`);
    const rows = JSON.parse(result.stdout) as Array<{ id: string; popReceipt: string; content: string }>;
    return rows.map((row) => ({ id: `${row.id}|${row.popReceipt}`, body: row.content }));
  }

  async delete(messageId: string): Promise<void> {
    const [id, popReceipt] = messageId.split('|');
    const result = await this.run('az', this.args('delete', '--id', id!, '--pop-receipt', popReceipt!), { cwd: '/', timeoutMs: this.settings.timeoutMs });
    if (result.exitCode !== 0) throw new Error(`az storage message delete failed: ${result.stderr.trim()}`);
  }

  /**
   * `az storage` has no exact message-count command; the real count is a response header on the service's
   * own "get queue metadata" call, which `az storage message peek` does not surface. Peeking the maximum
   * (32) is good enough here because this is read only by tests and the doctor check, never by anything that
   * decides whether to scale: it is reported as "32+" once the real count may be higher than what was peeked.
   */
  async approximateLength(): Promise<number> {
    const result = await this.run('az', this.args('peek', '--num-messages', '32'), { cwd: '/', timeoutMs: this.settings.timeoutMs });
    if (result.exitCode !== 0) throw new Error(`az storage message peek failed: ${result.stderr.trim()}`);
    return (JSON.parse(result.stdout) as unknown[]).length;
  }
}
