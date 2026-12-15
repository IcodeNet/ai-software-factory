import { describe, expect, it } from 'vitest';
import type { CommandRunner } from '../lib/run-command';
import { createOpenPullRequestFinder } from './pull-request';

function recordingRunner(stdout: string): { runner: CommandRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: CommandRunner = (command, args) => {
    calls.push([command, ...args]);
    return Promise.resolve({ exitCode: 0, stdout, stderr: '' });
  };
  return { runner, calls };
}

describe('createOpenPullRequestFinder', () => {
  it('should ask for open pull requests from the branch and return the link when GitHub has one', async () => {
    const { runner, calls } = recordingRunner('https://example.test/acme/widgets/pull/6\n');

    const found = await createOpenPullRequestFinder({ provider: 'github', baseBranch: 'main', timeoutMs: 1000 }, runner, {})({ workspacePath: '/repo', branchName: 'factory-improve/abc12345' });

    expect({ found, calls }).toEqual({ found: 'https://example.test/acme/widgets/pull/6', calls: [['gh', 'pr', 'list', '--head', 'factory-improve/abc12345', '--state', 'open', '--json', 'url', '--jq', '.[0].url']] });
  });

  it('should return undefined when the code host lists none', async () => {
    const { runner } = recordingRunner('\n');

    const found = await createOpenPullRequestFinder({ provider: 'azure_devops', baseBranch: 'main', timeoutMs: 1000, orgUrl: 'https://example.test/acme', project: 'shop', repository: 'widgets' }, runner, {})({ workspacePath: '/repo', branchName: 'factory-improve/abc12345' });

    expect(found).toBeUndefined();
  });
});
