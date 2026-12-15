import type { CommandRunner } from '../lib/run-command';
import { runOrThrow } from '../lib/run-command';

export interface PullRequestSettings {
  provider: 'github' | 'azure_devops';
  baseBranch: string;
  timeoutMs: number;
  token?: string;
  orgUrl?: string;
  project?: string;
  repository?: string;
}

export interface PullRequestInput {
  workspacePath: string;
  branchName: string;
  title: string;
  body: string;
}

export type PullRequestOpener = (input: PullRequestInput) => Promise<string>;

/** gh and az read their token from fixed env names; VCS_TOKEN is mapped to them only for that child process. */
export function cliEnv(settings: Pick<PullRequestSettings, 'provider' | 'token'>, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const base = { PATH: env.PATH ?? '/usr/local/bin:/usr/bin:/bin', HOME: env.HOME ?? '/tmp' };
  if (!settings.token) return base;
  return settings.provider === 'github' ? { ...base, GH_TOKEN: settings.token } : { ...base, AZURE_DEVOPS_EXT_PAT: settings.token };
}

export function createPullRequestOpener(settings: PullRequestSettings, runner: CommandRunner, env: NodeJS.ProcessEnv = process.env): PullRequestOpener {
  return async (input) => {
    const options = { cwd: input.workspacePath, timeoutMs: settings.timeoutMs, env: cliEnv(settings, env) };
    if (settings.provider === 'github') {
      const result = await runOrThrow(runner, 'gh', ['pr', 'create', '--head', input.branchName, '--base', settings.baseBranch, '--title', input.title, '--body', input.body], options);
      return result.stdout.trim();
    }
    const result = await runOrThrow(
      runner,
      'az',
      [
        'repos', 'pr', 'create',
        '--organization', settings.orgUrl ?? '',
        '--project', settings.project ?? '',
        '--repository', settings.repository ?? '',
        '--source-branch', input.branchName,
        '--target-branch', settings.baseBranch,
        '--title', input.title,
        '--description', input.body,
        '--query', 'pullRequestId',
        '--output', 'tsv',
      ],
      options,
    );
    return result.stdout.trim();
  };
}

/** Returns the open pull request from `branchName`, or undefined; for GitHub its URL, for Azure Repos its id. */
export type OpenPullRequestFinder = (input: { workspacePath: string; branchName: string }) => Promise<string | undefined>;

export function createOpenPullRequestFinder(settings: PullRequestSettings, runner: CommandRunner, env: NodeJS.ProcessEnv = process.env): OpenPullRequestFinder {
  return async (input) => {
    const options = { cwd: input.workspacePath, timeoutMs: settings.timeoutMs, env: cliEnv(settings, env) };
    if (settings.provider === 'github') {
      const result = await runOrThrow(runner, 'gh', ['pr', 'list', '--head', input.branchName, '--state', 'open', '--json', 'url', '--jq', '.[0].url'], options);
      return result.stdout.trim() || undefined;
    }
    const result = await runOrThrow(
      runner,
      'az',
      [
        'repos', 'pr', 'list',
        '--organization', settings.orgUrl ?? '',
        '--project', settings.project ?? '',
        '--repository', settings.repository ?? '',
        '--source-branch', input.branchName,
        '--status', 'active',
        '--query', '[0].pullRequestId',
        '--output', 'tsv',
      ],
      options,
    );
    return result.stdout.trim() || undefined;
  };
}
