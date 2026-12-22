import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../../lib/run-command';
import { readGitHubCredentialAccountId } from './github-aeep-credential';

const probe = { token: 'fixture-only', trustedDirectory: '/trusted', timeoutMs: 1000 };
const runnerOf = (exitCode: number, stdout: string) => vi.fn<CommandRunner>(async () => ({ exitCode, stdout, stderr: '' }));

describe('credential account read', () => {
  it('should return the numeric id and pass the token only through the environment', async () => {
    const runner = runnerOf(0, JSON.stringify({ id: 9001, login: 'x' }));
    expect(await readGitHubCredentialAccountId(probe, runner, { PATH: '/bin' })).toBe(9001);
    const [, args, options] = runner.mock.calls[0] ?? [];
    if (args === undefined || options === undefined) throw new Error('no call');
    expect(args.join(' ')).not.toContain('fixture-only');
    expect(options.env?.GH_TOKEN).toBe('fixture-only');
    expect(args).toContain('GET');
  });

  it.each([[1, '{"id":1}'], [0, 'not json'], [0, '{"id":"7"}'], [0, '{"id":0}'], [0, '{}']])('should be undefined for exit %j and body %j', async (code, body) => {
    expect(await readGitHubCredentialAccountId(probe, runnerOf(code, body))).toBeUndefined();
  });

  it('should be undefined when the runner throws or the settings are invalid, without calling the host', async () => {
    expect(await readGitHubCredentialAccountId(probe, vi.fn<CommandRunner>(async () => { throw new Error('x'); }))).toBeUndefined();
    const runner = runnerOf(0, '{"id":5}');
    expect(await readGitHubCredentialAccountId({ ...probe, token: ' ' }, runner)).toBeUndefined();
    expect(await readGitHubCredentialAccountId({ ...probe, trustedDirectory: 'relative' }, runner)).toBeUndefined();
    expect(runner).not.toHaveBeenCalled();
  });
});
