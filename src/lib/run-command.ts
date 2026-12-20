import { execFile } from 'node:child_process';
import fs from 'node:fs';

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type CommandRunner = (command: string, args: string[], options: RunOptions) => Promise<RunResult>;

/**
 * Node reports a missing working folder as `spawn <command> ENOENT`, which reads as "the program is not installed".
 * Name the folder instead, so the person fixes the right thing.
 */
function describeSpawnFailure(command: string, cwd: string, error: { code?: unknown; message: string }): string {
  if (error.code === 'ENOENT' && !fs.existsSync(cwd)) return `the folder ${cwd} does not exist, so ${command} could not start there`;
  return error.message;
}

/**
 * A git hook exports variables that pick the repository (GIT_DIR and friends). Left in place they send every git command in
 * another folder back to the hook's repository, so the factory's own workspaces and clones break when it runs under a hook.
 */
// Git's own list of repository-local variables (`git rev-parse --local-env-vars`) without the config ones (GIT_CONFIG,
// GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT), which are kept, plus GIT_NAMESPACE and GIT_QUARANTINE_PATH.
const GIT_REPOSITORY_VARIABLES = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_PREFIX',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
];

function environmentFor(command: string, env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  const base = env ?? process.env;
  if (command !== 'git') return base;
  const clean = { ...base };
  for (const name of GIT_REPOSITORY_VARIABLES) delete clean[name];
  return clean;
}

/** Uses execFile with an argument array, never a shell, so ticket text cannot inject commands. */
export const runCommand: CommandRunner = (command, args, options) =>
  new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options.cwd,
        env: environmentFor(command, options.env),
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 20 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
        const spawnMessage = error && typeof error.code !== 'number' ? `\n${describeSpawnFailure(command, options.cwd, error)}` : '';
        resolve({ exitCode, stdout: String(stdout), stderr: `${String(stderr)}${spawnMessage}` });
      },
    );
  });

export class CommandFailedError extends Error {
  constructor(
    readonly command: string,
    readonly result: RunResult,
  ) {
    super(`${command} exited with ${result.exitCode}: ${result.stderr.slice(-500)}`);
    this.name = 'CommandFailedError';
  }
}

export async function runOrThrow(runner: CommandRunner, command: string, args: string[], options: RunOptions): Promise<RunResult> {
  const result = await runner(command, args, options);
  if (result.exitCode !== 0) {
    throw new CommandFailedError(`${command} ${args[0] ?? ''}`.trim(), result);
  }
  return result;
}
