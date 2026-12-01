import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../lib/run-command';
import { checkPipelineCommands } from './pipeline-checks';

const FOUND = { exitCode: 0, stdout: '/usr/bin/x', stderr: '' };
const MISSING = { exitCode: 1, stdout: '', stderr: '' };

/** `command -v` is asked through sh with the program as the fourth argument; only the named programs are present. */
function runnerWith(present: string[]): CommandRunner {
  return async (_command, args) => (present.includes(args[3] ?? '') ? FOUND : MISSING);
}

describe('checkPipelineCommands', () => {
  it('should pass as optional when no prepare commands are set and verify is empty', async () => {
    const results = await checkPipelineCommands({}, { runner: runnerWith([]), cwd: '/w' });

    expect(results).toEqual([{ name: 'prepare-commands', ok: true, required: false, detail: 'PREPARE_COMMANDS unset; no prepare step' }]);
  });

  it('should pass when every program in the prepare commands is on PATH', async () => {
    const results = await checkPipelineCommands({ PREPARE_COMMANDS: 'npm ci;npm run codegen' }, { runner: runnerWith(['npm']), cwd: '/w' });

    expect(results).toEqual([{ name: 'prepare-commands', ok: true, required: true, detail: 'npm found on PATH' }]);
  });

  it('should fail and name the program when a prepare command starts with a missing program', async () => {
    const results = await checkPipelineCommands({ PREPARE_COMMANDS: 'pnpm install' }, { runner: runnerWith(['npm']), cwd: '/w' });

    expect(results).toEqual([{ name: 'prepare-commands', ok: false, required: true, detail: 'not found on PATH: pnpm' }]);
  });

  it('should list every missing program at once when several are missing', async () => {
    const results = await checkPipelineCommands({ VERIFY_COMMANDS: 'make test;cargo build' }, { runner: runnerWith([]), cwd: '/w' });

    expect(results.at(-1)).toEqual({ name: 'verify-commands', ok: false, required: true, detail: 'not found on PATH: make, cargo' });
  });

  it('should look each program up once when it repeats', async () => {
    const runner = vi.fn<CommandRunner>(async () => FOUND);

    await checkPipelineCommands({ VERIFY_COMMANDS: 'npm test;npm run build' }, { runner, cwd: '/w' });

    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('should run no command from the settings when it checks them', async () => {
    const runner = vi.fn<CommandRunner>(async () => FOUND);

    await checkPipelineCommands({ PREPARE_COMMANDS: 'rm -rf /' }, { runner, cwd: '/w' });

    expect(runner).toHaveBeenCalledWith('sh', ['-c', 'command -v "$1"', 'sh', 'rm'], { cwd: '/w', timeoutMs: 10_000 });
  });

  it('should fail when agent review is on and the persona folder is not set', async () => {
    const results = await checkPipelineCommands({ REVIEWER_ADAPTER: 'persona-agent' }, { runner: runnerWith([]), cwd: '/w' });

    expect(results.at(-1)).toEqual({ name: 'review-panel', ok: false, required: true, detail: 'REVIEWER_ADAPTER=persona-agent needs PERSONAS_DIR' });
  });

  it('should add no review check when the score gate is used', async () => {
    const results = await checkPipelineCommands({}, { runner: runnerWith([]), cwd: '/w' });

    expect(results.map((result) => result.name)).toEqual(['prepare-commands']);
  });
});
