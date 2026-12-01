import { runCommand, type CommandRunner } from '../lib/run-command';
import { findingSchema, ScannerUnavailableError, type Finding, type ScanDimension, type ScannerPort, type ScanOutcome } from '../ports/scanner';

export interface CommandScannerOptions {
  dimension: ScanDimension;
  /** The program and its arguments, already split. Never run through a shell. */
  command: string[];
  timeoutMs: number;
  /** At most this many findings are kept from one run; a scanner that prints thousands cannot flood memory. */
  maxFindings?: number;
  runner?: CommandRunner;
}

const DEFAULT_MAX_FINDINGS = 200;

/** Reads one JSON object per line and keeps the valid ones. Blank lines are skipped; anything else that is not a finding is counted. */
export function parseFindings(output: string, maxFindings: number): ScanOutcome {
  const findings: Finding[] = [];
  let rejected = 0;
  for (const line of output.split('\n')) {
    const text = line.trim();
    if (text === '') continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      rejected += 1;
      continue;
    }
    const result = findingSchema.safeParse(parsed);
    if (!result.success) {
      rejected += 1;
      continue;
    }
    if (findings.length < maxFindings) findings.push(result.data);
  }
  return { findings, rejected };
}

/** Splits a command line on spaces, keeping text inside single or double quotes together. No variables, no pipes, no shell. */
/** The line that says what went wrong. Node ends a crash with a version footer and a blank line, which says nothing, so those are skipped. */
export function failureReason(stderr: string, exitCode: number | null): string {
  const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !/^Node\.js v\d/.test(line) && !/^at\s/.test(line) && line !== '^');
  const reason = lines.find((line) => /error/i.test(line)) ?? lines.at(-1);
  return reason === undefined ? `exit code ${exitCode}` : reason;
}

export function splitCommand(text: string): string[] {
  const parts: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of text.matchAll(pattern)) parts.push(match[1] ?? match[2] ?? match[3] ?? '');
  return parts;
}

export function createCommandScanner(id: string, options: CommandScannerOptions): ScannerPort {
  const [program, ...args] = options.command;
  const run = options.runner ?? runCommand;
  return {
    id,
    dimension: options.dimension,
    async scan(repoPath, signal) {
      if (program === undefined) throw new ScannerUnavailableError(id, 'the command is empty');
      if (signal?.aborted === true) throw new ScannerUnavailableError(id, 'the scan was cancelled before it started');
      const result = await run(program, args, { cwd: repoPath, timeoutMs: options.timeoutMs });
      if (result.exitCode !== 0 && result.stdout.trim() === '') {
        throw new ScannerUnavailableError(id, failureReason(result.stderr, result.exitCode));
      }
      return parseFindings(result.stdout, options.maxFindings ?? DEFAULT_MAX_FINDINGS);
    },
  };
}
