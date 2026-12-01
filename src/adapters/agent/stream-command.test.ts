import { describe, expect, it, vi } from 'vitest';
import { streamCommand } from './stream-command';

/** These run the real `node` binary, so they prove the child is spawned, streamed and killed for real. */
describe('streamCommand', () => {
  it('should call onOutput for each chunk and keep the output when the process prints', async () => {
    const onOutput = vi.fn();

    const result = await streamCommand(process.execPath, ['-e', 'process.stdout.write("a"); process.stderr.write("b")'], { cwd: process.cwd(), onOutput, timeoutMs: 10_000 });

    expect(result).toEqual({ exitCode: 0, stdout: 'a', stderr: 'b', timedOut: false, aborted: false });
    expect(onOutput).toHaveBeenCalledTimes(2);
  });

  it('should kill the process and report a timeout when it runs past the limit', async () => {
    const result = await streamCommand(process.execPath, ['-e', 'setTimeout(() => undefined, 10_000)'], { cwd: process.cwd(), timeoutMs: 100 });

    expect(result).toMatchObject({ timedOut: true, aborted: false });
  });

  it('should kill the process and report an abort when the signal fires', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);

    const result = await streamCommand(process.execPath, ['-e', 'setTimeout(() => undefined, 10_000)'], { cwd: process.cwd(), timeoutMs: 10_000, signal: controller.signal });

    expect(result).toMatchObject({ timedOut: false, aborted: true });
  });

  it('should report a spawn failure when the binary does not exist', async () => {
    const result = await streamCommand('definitely-not-a-real-binary-w5b', [], { cwd: process.cwd(), timeoutMs: 1000 });

    expect(result).toMatchObject({ exitCode: 1, spawnFailed: true });
  });
});
