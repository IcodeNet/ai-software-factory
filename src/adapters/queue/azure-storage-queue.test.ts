import { describe, expect, it, vi } from 'vitest';
import { AzureStorageQueueAdapter } from './azure-storage-queue';

const SETTINGS = { accountName: 'facstore', queueName: 'tickets', authMode: 'login' as const, timeoutMs: 5000 };

describe('AzureStorageQueueAdapter', () => {
  it('should put a message and return the id az gives back', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: '{"messageId":"m-1","popReceipt":"ignored-here"}', stderr: '' }));
    const adapter = new AzureStorageQueueAdapter(run, SETTINGS);

    await expect(adapter.send('ticket-1')).resolves.toBe('m-1');

    expect(run).toHaveBeenCalledWith(
      'az',
      ['storage', 'message', 'put', '--content', 'ticket-1', '--account-name', 'facstore', '--queue-name', 'tickets', '--auth-mode', 'login', '-o', 'json'],
      { cwd: '/', timeoutMs: 5000 },
    );
  });

  it('should throw with az\'s own error text when put fails', async () => {
    const run = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'queue not found' }));

    await expect(new AzureStorageQueueAdapter(run, SETTINGS).send('x')).rejects.toThrow('queue not found');
  });

  it('should join the message id and the pop receipt so delete has both later', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: '[{"id":"m-1","popReceipt":"p-1","content":"ticket-1"}]', stderr: '' }));

    const received = await new AzureStorageQueueAdapter(run, SETTINGS).receive(5, 60_000);

    expect(received).toEqual([{ id: 'm-1|p-1', body: 'ticket-1' }]);
  });

  it('should pass the visibility timeout to az as whole seconds, rounded up', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: '[]', stderr: '' }));

    await new AzureStorageQueueAdapter(run, SETTINGS).receive(5, 1500);

    expect(run).toHaveBeenCalledWith('az', expect.arrayContaining(['--visibility-timeout', '2']), expect.anything());
  });

  it('should split the joined message id back into id and pop receipt for delete', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));

    await new AzureStorageQueueAdapter(run, SETTINGS).delete('m-1|p-1');

    expect(run).toHaveBeenCalledWith(
      'az',
      ['storage', 'message', 'delete', '--id', 'm-1', '--pop-receipt', 'p-1', '--account-name', 'facstore', '--queue-name', 'tickets', '--auth-mode', 'login', '-o', 'json'],
      { cwd: '/', timeoutMs: 5000 },
    );
  });

  it('should count messages from a peek, capped at the 32 az allows', async () => {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify(Array.from({ length: 3 }, (_, i) => ({ id: `m-${i}` }))), stderr: '' }));

    await expect(new AzureStorageQueueAdapter(run, SETTINGS).approximateLength()).resolves.toBe(3);

    expect(run).toHaveBeenCalledWith('az', expect.arrayContaining(['peek', '--num-messages', '32']), expect.anything());
  });
});
