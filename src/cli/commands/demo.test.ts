import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../../lib/run-command';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { demoCommand, findPackageRoot } from './demo';

const SAMPLE_STDOUT = [
  'outcome: {"status":"branch_pushed","ticketId":"SAMPLE-1"}',
  "lessons stored: [ 'rule' ]",
  "branches on origin: [ 'ai-factory/sample-1', 'main' ]",
  'commit on work branch: feat(SAMPLE-1): Add a greet function',
  'temp folder: /tmp/factory-sample-abc',
].join('\n');

describe('demoCommand', () => {
  it('should run the sample script without a shell when called', async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ exitCode: 0, stdout: SAMPLE_STDOUT, stderr: '' }));

    await demoCommand(makeMockCliContext({ env: { PATH: '/bin' } }), runner, '/repo');

    expect(runner.mock.calls[0]?.slice(0, 2)).toEqual(['/repo/node_modules/.bin/tsx', ['scripts/sample-ticket.ts']]);
  });

  it('should say where to look when the sample pushes its branch', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: SAMPLE_STDOUT, stderr: '' });

    const result = await demoCommand(makeMockCliContext(), runner, '/repo');

    expect(result.exitCode).toBe(0);
    expect(result.data.whereToLook).toEqual([
      "git -C '/tmp/factory-sample-abc/origin.git' log --oneline ai-factory/sample-1",
      "git -C '/tmp/factory-sample-abc/origin.git' show --stat ai-factory/sample-1",
      "ls '/tmp/factory-sample-abc'",
    ]);
  });

  it('should quote the temp folder in each where-to-look line when its path holds a space, a quote and $', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: "outcome: {\"status\":\"branch_pushed\"}\ntemp folder: /tmp/acme widgets o'brien $HOME", stderr: '' });

    const result = await demoCommand(makeMockCliContext(), runner, '/repo');

    expect(result.data.whereToLook).toEqual([
      "git -C '/tmp/acme widgets o'\\''brien $HOME/origin.git' log --oneline ai-factory/sample-1",
      "git -C '/tmp/acme widgets o'\\''brien $HOME/origin.git' show --stat ai-factory/sample-1",
      "ls '/tmp/acme widgets o'\\''brien $HOME'",
    ]);
  });

  it('should exit 1 with the full-output Fix when the sample does not push', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: '', stderr: 'boom' });

    const result = await demoCommand(makeMockCliContext(), runner, '/repo');

    expect(result.problems).toEqual([{ message: 'sample ticket ended with exit 1', fix: 'npm run sample:ticket   # same run, full output' }]);
  });
});

describe('findPackageRoot', () => {
  it('should find the folder holding package.json when started below it', () => {
    expect(findPackageRoot(__dirname)).toBe(path.resolve(__dirname, '..', '..', '..'));
  });
});
