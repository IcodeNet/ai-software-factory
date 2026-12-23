import fs from 'node:fs';
import path from 'node:path';
import { runCommand, type CommandRunner } from '../../lib/run-command';
import { shellQuote } from '../fixes';
import type { CliContext, CommandResult, Problem } from '../types';

export interface DemoData {
  status?: string;
  tempFolder?: string;
  branch?: string;
  whereToLook: string[];
  output: string;
}

/** The package root holds package.json; walking up works from src/ under tsx and from dist/ alike. */
export function findPackageRoot(start: string): string {
  let dir = start;
  while (!fs.existsSync(path.join(dir, 'package.json'))) {
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`no package.json above ${start}`);
    dir = parent;
  }
  return dir;
}

function lineValue(output: string, label: string): string | undefined {
  const line = output.split('\n').find((text) => text.startsWith(`${label}:`));
  return line?.slice(label.length + 1).trim();
}

/** Runs the same script as `npm run sample:ticket`, through execFile with no shell. */
export async function demoCommand(context: CliContext, runner: CommandRunner = runCommand, root = findPackageRoot(__dirname)): Promise<CommandResult<DemoData>> {
  const tsx = path.join(root, 'node_modules', '.bin', 'tsx');
  const result = await runner(tsx, ['scripts/sample-ticket.ts'], { cwd: root, env: { PATH: context.env.PATH, HOME: context.env.HOME, TMPDIR: context.env.TMPDIR, LOG_LEVEL: 'warn' }, timeoutMs: 300_000 });
  const output = `${result.stdout}${result.stderr}`.trim();
  const outcome = lineValue(result.stdout, 'outcome');
  const status = outcome === undefined ? undefined : /"status":"([^"]+)"/.exec(outcome)?.[1];
  const tempFolder = lineValue(result.stdout, 'temp folder');
  const branch = lineValue(result.stdout, 'commit on work branch') === undefined ? undefined : 'ai-factory/sample-1';
  const whereToLook = tempFolder === undefined ? [] : [`git -C ${shellQuote(path.join(tempFolder, 'origin.git'))} log --oneline ai-factory/sample-1`, `git -C ${shellQuote(path.join(tempFolder, 'origin.git'))} show --stat ai-factory/sample-1`, `ls ${shellQuote(tempFolder)}`];
  const ok = result.exitCode === 0 && status === 'branch_pushed';
  const problems: Problem[] = ok ? [] : [{ message: `sample ticket ended with ${status ?? `exit ${result.exitCode}`}`, fix: 'npm run sample:ticket   # same run, full output' }];
  return {
    command: 'demo',
    exitCode: ok ? 0 : 1,
    data: { ...(status === undefined ? {} : { status }), ...(tempFolder === undefined ? {} : { tempFolder }), ...(branch === undefined ? {} : { branch }), whereToLook, output },
    problems,
  };
}
