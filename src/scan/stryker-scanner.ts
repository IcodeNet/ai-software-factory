import { z } from 'zod';
import type { CommandRunner } from '../lib/run-command';
import { runCommand } from '../lib/run-command';
import { ScannerUnavailableError, type Finding, type FindingSeverity, type ScannerPort, type ScanOutcome } from '../ports/scanner';
import fs from 'node:fs';
import path from 'node:path';

/** The part of Stryker's JSON mutation report this scanner reads. Everything else in the file is ignored. */
const reportSchema = z.object({
  files: z.record(
    z.string(),
    z.object({
      mutants: z.array(
        z.object({
          id: z.string(),
          mutatorName: z.string(),
          status: z.string(),
          replacement: z.string().optional(),
          location: z.object({ start: z.object({ line: z.number().int() }) }),
        }),
      ),
    }),
  ),
});

/** A mutant that survives a change to a decision or a result says more than one that survives a change to a message. */
const HIGH_VALUE_MUTATORS: ReadonlySet<string> = new Set(['ConditionalExpression', 'EqualityOperator', 'LogicalOperator', 'ArithmeticOperator', 'BooleanLiteral']);

const MUTATOR_WORDS: Record<string, string> = {
  ConditionalExpression: 'a condition',
  EqualityOperator: 'a comparison',
  LogicalOperator: 'an and/or',
  ArithmeticOperator: 'a calculation',
  BooleanLiteral: 'a true/false value',
  StringLiteral: 'a piece of text',
  BlockStatement: 'a block of code',
  ArrayDeclaration: 'a list',
  MethodExpression: 'a method call',
  UnaryOperator: 'a sign',
  OptionalChaining: 'an optional step',
  ObjectLiteral: 'an object',
  UpdateOperator: 'a counter',
  AssignmentOperator: 'an assignment',
  ArrowFunction: 'a function',
};

export function severityFor(mutator: string): FindingSeverity {
  return HIGH_VALUE_MUTATORS.has(mutator) ? 'high' : 'medium';
}

function describeMutant(file: string, line: number, mutator: string, replacement: string | undefined): { title: string; body: string } {
  const what = MUTATOR_WORDS[mutator] ?? mutator;
  const change = replacement === undefined ? '' : ` Changing it to \`${replacement.slice(0, 80)}\` was tried.`;
  return {
    title: `Add a test that fails when ${what} changes in ${path.basename(file)}, line ${line}`,
    body: `A mutation test run changed ${what} on line ${line} of ${file} and every test still passed.${change} Write a test that fails for this change, then check the whole run still passes.`,
  };
}

/** Turns a Stryker JSON report into findings: one per mutant that survived. Paths are kept relative to the repository. */
export function findingsFromReport(reportText: string, maxFindings: number): ScanOutcome {
  let parsed: unknown;
  try {
    parsed = JSON.parse(reportText);
  } catch {
    return { findings: [], rejected: 1 };
  }
  const report = reportSchema.safeParse(parsed);
  if (!report.success) return { findings: [], rejected: 1 };
  const findings: Finding[] = [];
  for (const [file, entry] of Object.entries(report.data.files)) {
    for (const mutant of entry.mutants) {
      if (mutant.status !== 'Survived') continue;
      const line = mutant.location.start.line;
      const { title, body } = describeMutant(file, line, mutant.mutatorName, mutant.replacement);
      findings.push({ fingerprint: `mutation:${file}:${line}:${mutant.mutatorName}:${mutant.replacement ?? ''}`.slice(0, 200), title, body, severity: severityFor(mutant.mutatorName), file });
    }
  }
  return { findings: findings.slice(0, maxFindings), rejected: 0 };
}

export interface StrykerScannerOptions {
  /** The report Stryker writes, relative to the repository. */
  reportPath: string;
  /** The command that makes the report. Leave empty to read a report that already exists. */
  command: string[];
  timeoutMs: number;
  maxFindings?: number;
  runner?: CommandRunner;
  readFile?: (file: string) => string;
}

const DEFAULT_MAX_FINDINGS = 200;

/** Where Stryker's json reporter writes by default in the project's own config. The project must list the `json` reporter. */
export const STRYKER_REPORT = 'reports/mutation/mutation.json';

export function createStrykerScanner(id: string, options: StrykerScannerOptions): ScannerPort {
  const [program, ...args] = options.command;
  const run = options.runner ?? runCommand;
  const read = options.readFile ?? ((file: string) => fs.readFileSync(file, 'utf8'));
  return {
    id,
    dimension: 'testing',
    async scan(repoPath, signal) {
      if (signal?.aborted === true) throw new ScannerUnavailableError(id, 'the scan was cancelled before it started');
      if (program !== undefined) {
        const result = await run(program, args, { cwd: repoPath, timeoutMs: options.timeoutMs });
        if (result.exitCode !== 0 && !fs.existsSync(path.join(repoPath, options.reportPath))) {
          const last = result.stderr.trim().split('\n').at(-1) ?? '';
          throw new ScannerUnavailableError(id, last === '' ? `exit code ${result.exitCode}` : last);
        }
      }
      let text: string;
      try {
        text = read(path.join(repoPath, options.reportPath));
      } catch {
        throw new ScannerUnavailableError(id, `no report at ${options.reportPath}; check the stryker reporters include json`);
      }
      return findingsFromReport(text, options.maxFindings ?? DEFAULT_MAX_FINDINGS);
    },
  };
}
