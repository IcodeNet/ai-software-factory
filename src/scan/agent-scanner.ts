import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CommandRunner } from '../lib/run-command';
import type { AgentRunnerPort } from '../ports/agent-runner';
import { ScannerUnavailableError, type ScannerPort } from '../ports/scanner';
import { parseFindings } from './command-scanner';

export interface AgentScannerOptions {
  runAgent: AgentRunnerPort;
  /** At most this many suggestions are asked for, and kept, per run. */
  maxFindings: number;
  /** The persona that limits the agent to reading; without one the agent could edit the repository. */
  persona: string;
  runCommand: CommandRunner;
}

/**
 * A detached worktree of HEAD in a temp folder, removed after the run whatever happens. The persona guard refuses a
 * run that edits files but cannot undo the edit, so the agent never runs in the factory's own clone.
 */
async function inThrowawayWorktree<T>(runCommand: CommandRunner, repoPath: string, work: (worktree: string) => Promise<T>): Promise<T> {
  const worktree = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'factory-improve-')), 'repo');
  const git = (args: string[]) => runCommand('git', args, { cwd: repoPath });
  const added = await git(['worktree', 'add', '--detach', worktree, 'HEAD']);
  if (added.exitCode !== 0) throw new ScannerUnavailableError(AGENT_SCANNER_ID, `could not make a worktree to read: ${added.stderr.trim()}`);
  try {
    return await work(worktree);
  } finally {
    await git(['worktree', 'remove', '--force', worktree]);
    fs.rmSync(path.dirname(worktree), { recursive: true, force: true });
  }
}

export const AGENT_SCANNER_ID = 'agent';
export const IMPROVER_PERSONA = 'improver';

/** The answer format is the same JSON-lines shape the command scanner reads, so one parser and one schema check both. */
export function improvementPrompt(maxFindings: number): string {
  return [
    `List at most ${maxFindings} small improvements to this repository.`,
    'Answer with one JSON object per line and nothing else, no prose and no code fence.',
    'Each object has exactly these keys:',
    '{"fingerprint": "<stable id: area/short-slug>", "title": "<one line, under 120 characters>", "body": "<what to change, which files, and how to check it is done>", "severity": "low|medium|high", "file": "<main file path>"}',
    'Use the same fingerprint for the same gap on every run, so a gap is never ticketed twice.',
  ].join('\n');
}

/**
 * Asks the coding agent to read a throwaway copy of the repository and suggest improvements. The persona keeps it
 * read-only, and the persona guard refuses the run if any file changed. Its findings go through the same report, dedupe and dry-run
 * path as every other scanner.
 */
export function createAgentScanner(options: AgentScannerOptions): ScannerPort {
  return {
    id: AGENT_SCANNER_ID,
    dimension: 'design',
    async scan(repoPath, signal) {
      if (signal?.aborted === true) throw new ScannerUnavailableError(AGENT_SCANNER_ID, 'the scan was cancelled before it started');
      const result = await inThrowawayWorktree(options.runCommand, repoPath, (workspacePath) => options.runAgent({
        agentName: 'self-improve',
        taskInstruction: improvementPrompt(options.maxFindings),
        workspacePath,
        tier: 'high',
        role: 'review',
        persona: options.persona,
        captureOutput: true,
        ...(signal === undefined ? {} : { signal }),
      }));
      if (result.status !== 'ok') throw new ScannerUnavailableError(AGENT_SCANNER_ID, `the agent did not finish: ${result.reason}`);
      return parseFindings(result.output ?? '', options.maxFindings);
    },
  };
}
