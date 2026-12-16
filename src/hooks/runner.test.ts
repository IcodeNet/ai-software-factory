import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { makeMockHook } from './__mocks__/makeMockHook.mock';
import { createProtectedPathsHook } from './protected-paths';
import { HookRegistrationError, HookRunner } from './runner';

const CALL = { point: 'beforeTriage' as const, workflowId: 'ticket-to-pr', event: makeMockWorkEvent() };

describe('HookRunner', () => {
  it('should continue when no hook listens at the point', async () => {
    const runner = new HookRunner([makeMockHook({ points: ['afterOutcome'] })], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'continue' });
  });

  it('should return the block reason and hook id when a hook blocks', async () => {
    const runner = new HookRunner([makeMockHook({ id: 'paused-service', run: async () => ({ action: 'block', reason: 'service is paused' }) })], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'block', hookId: 'paused-service', reason: 'service is paused' });
  });

  it('should not run later hooks when an earlier hook blocks', async () => {
    const later = makeMockHook({ id: 'later' });
    const runner = new HookRunner([makeMockHook({ id: 'first', run: async () => ({ action: 'block', reason: 'no' }) }), later], makeMockLogger());

    await runner.run(CALL);

    expect(later.run).not.toHaveBeenCalled();
  });

  it('should continue when a fail-open hook throws', async () => {
    const runner = new HookRunner([makeMockHook({ run: async () => Promise.reject(new Error('metrics endpoint down')) })], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'continue' });
  });

  it('should block when a fail-closed hook throws', async () => {
    const runner = new HookRunner([makeMockHook({ id: 'secret-check', failureMode: 'fail-closed', run: async () => Promise.reject(new Error('scanner crashed')) })], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'block', hookId: 'secret-check', reason: 'hook failed: scanner crashed' });
  });

  it('should block when a fail-closed hook passes its timeout and ignores its signal', async () => {
    const runner = new HookRunner([makeMockHook({ id: 'slow', failureMode: 'fail-closed', timeoutMs: 20, run: () => new Promise(() => undefined) })], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'block', hookId: 'slow', reason: 'hook failed: timed out after 20ms' });
  });

  it('should continue when a fail-open hook passes its timeout', async () => {
    const runner = new HookRunner([makeMockHook({ timeoutMs: 20, run: () => new Promise(() => undefined) })], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'continue' });
  });

  it('should abort the hook signal when the hook times out', async () => {
    const seen: AbortSignal[] = [];
    const runner = new HookRunner(
      [
        makeMockHook({
          timeoutMs: 20,
          run: (_context, signal) => {
            seen.push(signal);
            return new Promise(() => undefined);
          },
        }),
      ],
      makeMockLogger(),
    );

    await runner.run(CALL);

    expect(seen[0]?.aborted).toBe(true);
  });

  it('should block when a fail-closed hook returns an invalid result', async () => {
    const broken = makeMockHook({ id: 'broken', failureMode: 'fail-closed', run: vi.fn().mockResolvedValue({ action: 'rewrite' }) });
    const runner = new HookRunner([broken], makeMockLogger());

    await expect(runner.run(CALL)).resolves.toEqual({ action: 'block', hookId: 'broken', reason: 'hook failed: returned an invalid result' });
  });

  it('should collect annotations and show earlier notes to later hooks when hooks annotate', async () => {
    const reader = makeMockHook({ id: 'reader' });
    const runner = new HookRunner([makeMockHook({ id: 'risky-paths', run: async () => ({ action: 'annotate', note: 'touches auth code' }) }), reader], makeMockLogger());

    await runner.run(CALL);

    expect(runner.annotations).toEqual(['[risky-paths] touches auth code']);
    expect(reader.run).toHaveBeenCalledWith(expect.objectContaining({ annotations: ['[risky-paths] touches auth code'] }), expect.any(AbortSignal));
  });

  it('should give hooks a frozen redacted event with no raw payload when it runs a hook', async () => {
    const reader = makeMockHook();
    const runner = new HookRunner([reader], makeMockLogger());

    await runner.run({ ...CALL, event: makeMockWorkEvent({ body: 'contact ada@example.test with token=abcdef123456', raw: { secret: 'x' } }) });

    const context = vi.mocked(reader.run).mock.calls[0]?.[0];
    expect(context?.event.body).toBe('contact [redacted] with token=[redacted]');
    expect(context?.event).not.toHaveProperty('raw');
    expect(context?.event.redacted).toBe(true);
    expect(Object.isFrozen(context?.event)).toBe(true);
  });

  it('should give hooks the diff paths read from the raw diff when the diff holds a masked secret', async () => {
    const hook = makeMockHook({ points: ['beforePullRequest'] });
    /** Built from pieces so the secret-scan hook does not read this file as holding a key. */
    const keyHeader = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const diff = `diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+${keyHeader}\ndiff --git a/infra/main.bicep b/infra/main.bicep\n--- a/infra/main.bicep\n+++ b/infra/main.bicep\n@@ -1 +1 @@\n+x\n`;
    const runner = new HookRunner([hook], makeMockLogger());

    await runner.run({ ...CALL, point: 'beforePullRequest', diff });

    expect(vi.mocked(hook.run).mock.calls[0]?.[0]).toMatchObject({ diff: 'diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+[redacted]\ndiff --git a/infra/main.bicep b/infra/main.bicep\n--- a/infra/main.bicep\n+++ b/infra/main.bicep\n@@ -1 +1 @@\n+x\n', diffPaths: { ok: true, paths: ['a.txt', 'infra/main.bicep'] } });
  });

  it('should keep annotations separate when a run is forked', async () => {
    const runner = new HookRunner([makeMockHook({ run: async () => ({ action: 'annotate', note: 'n' }) })], makeMockLogger());
    const fork = runner.fork();

    await fork.run(CALL);

    expect(runner.annotations).toEqual([]);
    expect(fork.annotations).toEqual(['[test-hook] n']);
  });

  it('should refuse registration when two hooks share an id', () => {
    expect(() => new HookRunner([makeMockHook(), makeMockHook()], makeMockLogger())).toThrow(HookRegistrationError);
  });

  it('should refuse registration when a hook names an unknown point', () => {
    const hook = makeMockHook({ points: ['beforeLunch' as never] });

    expect(() => new HookRunner([hook], makeMockLogger())).toThrow('unknown hook point beforeLunch');
  });

  it('should refuse registration when a hook timeout is zero', () => {
    expect(() => new HookRunner([makeMockHook({ timeoutMs: 0 })], makeMockLogger())).toThrow('timeoutMs must be 1-60000');
  });

  describe('when the diff is long', () => {
    const PR_CALL = { point: 'beforePullRequest' as const, workflowId: 'ticket-to-pr', event: makeMockWorkEvent() };
    const fileDiff = (file: string, lines: number): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,${lines} @@\n${'+const value = 1;\n'.repeat(lines)}`;

    it('should block a diff over 64 KB when its last file is on a protected path', async () => {
      const diff = fileDiff('src/big.ts', 6_000) + fileDiff('infra/main.bicep', 2);
      expect(diff.length).toBeGreaterThan(100_000);
      const runner = new HookRunner([createProtectedPathsHook(['infra/'])], makeMockLogger());

      await expect(runner.run({ ...PR_CALL, diff })).resolves.toMatchObject({ action: 'block', hookId: 'protected-paths', reason: 'diff touches protected paths: infra/main.bicep' });
    });

    it('should keep a changed path whole when the path itself looks like a token', async () => {
      const odd = `infra/${'abcdefg'.repeat(8).slice(0, 52)}`;
      const runner = new HookRunner([createProtectedPathsHook(['infra/'])], makeMockLogger());

      await expect(runner.run({ ...PR_CALL, diff: fileDiff(odd, 1) })).resolves.toMatchObject({ action: 'block', hookId: 'protected-paths' });
    });

    /** Built from pieces so the secret-scan hook does not read this file as holding a key. */
    const keyHeader = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');

    it.each([['\n', 'line feeds'], ['\r\n', 'carriage returns and line feeds']])('should block a protected file that follows a private key with no end line (%#: %s)', async (eol) => {
      const diff = [`diff --git a/src/a.ts b/src/a.ts`, `+${keyHeader}`, `+${'Abc1'.repeat(16)}`, 'diff --git a/infra/z.ts b/infra/z.ts', '+x', ''].join(eol);
      const runner = new HookRunner([createProtectedPathsHook(['infra/'])], makeMockLogger());

      await expect(runner.run({ ...PR_CALL, diff })).resolves.toMatchObject({ action: 'block', hookId: 'protected-paths' });
    });

    it('should mask a secret in the diff body and pass the whole diff to the hook', async () => {
      const seen: string[] = [];
      const hook = makeMockHook({ points: ['beforePullRequest'], run: async (context) => { seen.push(context.diff ?? ''); return { action: 'continue' }; } });
      const diff = fileDiff('src/big.ts', 6_000) + 'diff --git a/.env b/.env\n+VCS_TOKEN=fake-value-123\n';
      await new HookRunner([hook], makeMockLogger()).run({ ...PR_CALL, diff });

      expect(seen[0]).toContain('diff --git a/.env b/.env');
      expect(seen[0]).toContain('+VCS_TOKEN=[redacted]');
      expect(seen[0]).not.toContain('fake-value-123');
    });
  });
});
