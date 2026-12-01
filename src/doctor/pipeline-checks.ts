import type { CommandRunner } from '../lib/run-command';
import type { CheckResult } from './checks';

export interface PipelineCheckSettings {
  PREPARE_COMMANDS?: string;
  DELIVERY_CHECK_COMMANDS?: string;
  VERIFY_COMMANDS?: string;
  REVIEWER_ADAPTER?: string;
  PERSONAS_DIR?: string;
}

export interface PipelineCheckDeps {
  runner: CommandRunner;
  cwd: string;
}

/** The first word of each `;`-separated command, which must be a program on PATH. */
function programsOf(commands: string): string[] {
  return [...new Set(commands.split(';').map((command) => command.trim().split(/\s+/)[0] ?? '').filter((program) => program.length > 0))];
}

async function onPath(deps: PipelineCheckDeps, program: string): Promise<boolean> {
  const result = await deps.runner('sh', ['-c', 'command -v "$1"', 'sh', program], { cwd: deps.cwd, timeoutMs: 10_000 });
  return result.exitCode === 0;
}

/**
 * Looks up the programs the worktree commands start with, without running them. A missing program would fail every
 * ticket, and prepare failures use no repair attempts, so the doctor says so before the first ticket does.
 */
export async function checkPipelineCommands(settings: PipelineCheckSettings, deps: PipelineCheckDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const groups: Array<[string, string | undefined]> = [
    ['prepare-commands', settings.PREPARE_COMMANDS],
    ['verify-commands', settings.VERIFY_COMMANDS],
    ['delivery-check', settings.DELIVERY_CHECK_COMMANDS],
  ];
  for (const [name, commands] of groups) {
    if (commands === undefined || commands.trim() === '') {
      if (name === 'prepare-commands') results.push({ name, ok: true, required: false, detail: 'PREPARE_COMMANDS unset; no prepare step' });
      continue;
    }
    const programs = programsOf(commands);
    const missing: string[] = [];
    for (const program of programs) if (!(await onPath(deps, program))) missing.push(program);
    results.push({ name, ok: missing.length === 0, required: true, detail: missing.length === 0 ? `${programs.join(', ')} found on PATH` : `not found on PATH: ${missing.join(', ')}` });
  }
  if (settings.REVIEWER_ADAPTER === 'persona-agent' && !settings.PERSONAS_DIR) {
    results.push({ name: 'review-panel', ok: false, required: true, detail: 'REVIEWER_ADAPTER=persona-agent needs PERSONAS_DIR' });
  }
  return results;
}
