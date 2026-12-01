import { spawn } from 'node:child_process';
import type { RunOptions, RunResult } from '../../lib/run-command';

export interface AgentRunOptions extends RunOptions {
  /** Called on every stdout or stderr chunk. */
  onOutput?: () => void;
  signal?: AbortSignal;
}

export interface AgentCommandResult extends RunResult {
  timedOut?: boolean;
  /** The workflow aborted the run, for example because the step went idle. */
  aborted?: boolean;
  /** The process never started, for example because the binary is missing. */
  spawnFailed?: boolean;
}

/** `runCommand` from lib/run-command fits this type too; it just never calls `onOutput`. */
export type AgentCommandRunner = (command: string, args: string[], options: AgentRunOptions) => Promise<AgentCommandResult>;

const KEEP_OUTPUT_BYTES = 1024 * 1024;

function keepTail(text: string): string {
  return text.length > KEEP_OUTPUT_BYTES ? text.slice(-KEEP_OUTPUT_BYTES) : text;
}

/**
 * Spawns with an argument array and no shell, like `runCommand`, but streams output so each chunk can count as
 * progress. A wall-clock timeout and the abort signal both kill the child.
 */
export const streamCommand: AgentCommandRunner = (command, args, options) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const child = spawn(command, args, { cwd: options.cwd, env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const kill = () => child.kill('SIGTERM');
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs ?? 120_000);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = (result: AgentCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = keepTail(stdout + chunk.toString('utf8'));
      options.onOutput?.();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = keepTail(stderr + chunk.toString('utf8'));
      options.onOutput?.();
    });
    child.on('error', (error) => finish({ exitCode: 1, stdout, stderr: `${stderr}\n${error.message}`, spawnFailed: true }));
    child.on('close', (code) => finish({ exitCode: code ?? 1, stdout, stderr, timedOut, aborted }));
    if (options.signal?.aborted) onAbort();
  });
