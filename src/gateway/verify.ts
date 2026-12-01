import type { CommandRunner } from '../lib/run-command';
import { headTail } from '../lib/truncate';
import { minimalEnv } from '../lib/minimal-env';

export interface VerificationResult {
  passed: boolean;
  output: string;
}

export type Verifier = (workspacePath: string) => Promise<VerificationResult>;

/** Byte budget for the transcript; the first command line and the last error lines both survive a cut. */
export const OUTPUT_BYTES = 2500;

/** Generated code runs here, so it gets no gateway secrets: only what a test runner needs. */
export function verifierEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...minimalEnv(parent), CI: 'true', NODE_ENV: 'test' };
}

/** Runs each command in order and stops at the first failure; long output keeps its head and tail for the repair prompt. */
export function createVerifier(commands: string[][], runner: CommandRunner, timeoutMs: number, baseEnv: NodeJS.ProcessEnv = process.env): Verifier {
  const env = verifierEnvironment(baseEnv);
  return async (workspacePath) => {
    const transcript: string[] = [];
    for (const [command, ...args] of commands) {
      if (!command) continue;
      const result = await runner(command, args, { cwd: workspacePath, timeoutMs, env });
      transcript.push(`$ ${[command, ...args].join(' ')}\n${result.stdout}\n${result.stderr}`);
      if (result.exitCode !== 0) {
        return { passed: false, output: headTail(transcript.join('\n'), OUTPUT_BYTES) };
      }
    }
    return { passed: true, output: headTail(transcript.join('\n'), OUTPUT_BYTES) };
  };
}
