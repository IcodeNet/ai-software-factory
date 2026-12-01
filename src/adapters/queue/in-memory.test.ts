import { describe, expect, it } from 'vitest';
import { InMemoryQueue } from './in-memory';

describe('InMemoryQueue', () => {
  it('should return nothing to receive when the queue is empty', async () => {
    expect(await new InMemoryQueue().receive(10, 1000)).toEqual([]);
  });

  it('should deliver a sent message to receive', async () => {
    const queue = new InMemoryQueue();
    await queue.send('ticket-1');

    const received = await queue.receive(10, 1000);

    expect(received).toHaveLength(1);
    expect(received[0]!.body).toBe('ticket-1');
  });

  it('should report the number of messages waiting', async () => {
    const queue = new InMemoryQueue();
    await queue.send('a');
    await queue.send('b');

    expect(await queue.approximateLength()).toBe(2);
  });

  it('should not deliver a message a second time while its visibility timeout has not expired', async () => {
    const queue = new InMemoryQueue();
    await queue.send('ticket-1');
    await queue.receive(10, 60_000);

    expect(await queue.receive(10, 60_000)).toEqual([]);
  });

  it('should deliver a message again once its visibility timeout has expired', async () => {
    const queue = new InMemoryQueue();
    await queue.send('ticket-1');
    await queue.receive(10, 0);

    const redelivered = await queue.receive(10, 60_000);

    expect(redelivered).toHaveLength(1);
    expect(redelivered[0]!.body).toBe('ticket-1');
  });

  it('should stop a message being redelivered once it is deleted', async () => {
    const queue = new InMemoryQueue();
    await queue.send('ticket-1');
    const [received] = await queue.receive(10, 0);
    await queue.delete(received!.id);

    expect(await queue.receive(10, 60_000)).toEqual([]);
    expect(await queue.approximateLength()).toBe(0);
  });

  it('should respect the max count given to receive', async () => {
    const queue = new InMemoryQueue();
    await queue.send('a');
    await queue.send('b');
    await queue.send('c');

    expect(await queue.receive(2, 1000)).toHaveLength(2);
  });
});
