import { randomUUID } from 'node:crypto';
import type { QueueMessage, QueuePort } from '../../ports/queue';

interface Held {
  message: QueueMessage;
  visibleAt: number;
}

/**
 * All in one process, nothing durable. Used for local development (no Azure needed) and for every test that
 * exercises the queue-driven worker loop without a real Storage Queue.
 */
export class InMemoryQueue implements QueuePort {
  private readonly held = new Map<string, Held>();

  async send(body: string): Promise<string> {
    const id = randomUUID();
    this.held.set(id, { message: { id, body }, visibleAt: 0 });
    return id;
  }

  async receive(max: number, visibilityTimeoutMs: number): Promise<QueueMessage[]> {
    const now = Date.now();
    const taken: QueueMessage[] = [];
    for (const held of this.held.values()) {
      if (taken.length >= max) break;
      if (held.visibleAt > now) continue;
      held.visibleAt = now + visibilityTimeoutMs;
      taken.push(held.message);
    }
    return taken;
  }

  async delete(messageId: string): Promise<void> {
    this.held.delete(messageId);
  }

  async approximateLength(): Promise<number> {
    return this.held.size;
  }
}
