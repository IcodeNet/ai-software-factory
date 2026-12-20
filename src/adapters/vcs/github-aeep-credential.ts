import path from 'node:path';
import { z } from 'zod';
import type { CommandRunner } from '../../lib/run-command';
import { cliEnv } from '../../vcs/pull-request';

const account = z.object({ id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) });

export interface GitHubCredentialProbe { token: string; trustedDirectory: string; timeoutMs: number }

/**
 * The numeric id of the account a token acts as, or undefined when it cannot be read. The start-up check compares this
 * with the gateway author id, so a repair credential that acts as another account is refused. Read-only. The token
 * reaches the child process through its environment only, never an argument or a log.
 */
export async function readGitHubCredentialAccountId(probe: GitHubCredentialProbe, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): Promise<number | undefined> {
  if (typeof probe.token !== 'string' || !probe.token.trim() || !path.isAbsolute(probe.trustedDirectory) ||
      !Number.isSafeInteger(probe.timeoutMs) || probe.timeoutMs < 1 || probe.timeoutMs > 30_000) return undefined;
  const childEnv = { ...cliEnv({ provider: 'github', token: probe.token }, env), GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  try {
    const response = await runner('gh', ['api', '--hostname', 'github.com', '--method', 'GET', 'user'],
      { cwd: probe.trustedDirectory, timeoutMs: probe.timeoutMs, env: childEnv });
    if (response.exitCode !== 0 || response.stdout.length > 100_000) return undefined;
    const parsed = account.safeParse(JSON.parse(response.stdout));
    return parsed.success ? parsed.data.id : undefined;
  } catch { return undefined; }
}
