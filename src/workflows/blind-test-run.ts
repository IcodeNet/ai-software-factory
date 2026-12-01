import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentRequest, AgentRunnerPort } from '../ports/agent-runner';
import type { CommandRunner } from '../lib/run-command';
import type { WorkItem } from '../ports/work-item';
import { BLIND_TEST_FILE, blindTestTask } from './blind-tests';

export interface BlindTestResult {
  /** 'skipped' means the blind agent wrote no test file at all, most often because the ticket named nothing to test. */
  status: 'passed' | 'failed' | 'skipped';
  /** One line for the PR body / job result; never the full test output, so it stays short wherever it is shown. */
  note: string;
}

export interface BlindTestOptions {
  agentName: string;
  tier: 'low' | 'high';
  /** The already-verified worktree the blind test is checked against; never written to except by copying one file in, running it, then removing it. */
  workspacePath: string;
  /** How the blind test file is actually run once copied in, e.g. { command: 'npx', args: ['vitest', 'run', 'blind.test.ts'] }. */
  testCommand: { command: string; args: string[] };
  timeoutMs: number;
}

/**
 * Runs a second, blind agent on a ticket, writing one test file from the ticket text alone, then checks that
 * file against the (already-reviewed) real change. This never blocks or repairs a ticket on its own -- see
 * docs/decisions, option B -- it only produces a one-line note for a human to read. The blind agent runs in
 * a bare empty folder, never the real worktree or repo, so it has nothing to copy the real code's mistakes
 * from even if it tried to look. Always cleans up its own folder and the copied test file, even on a throw.
 */
export async function runBlindTests(item: Pick<WorkItem, 'id' | 'title' | 'description' | 'acceptanceCriteria'>, runAgent: AgentRunnerPort, run: CommandRunner, options: BlindTestOptions): Promise<BlindTestResult> {
  const blindDir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-blind-'));
  try {
    const request: AgentRequest = {
      agentName: options.agentName,
      taskInstruction: blindTestTask(item, BLIND_TEST_FILE),
      workspacePath: blindDir,
      tier: options.tier,
      role: 'implement',
    };
    const agentResult = await runAgent(request);
    if (agentResult.status !== 'ok') {
      return { status: 'skipped', note: `independent tests: skipped (the blind test writer did not finish: ${agentResult.status})` };
    }

    const blindTestPath = path.join(blindDir, BLIND_TEST_FILE);
    const wroteATest = await fs
      .stat(blindTestPath)
      .then(() => true)
      .catch(() => false);
    if (!wroteATest) {
      return { status: 'skipped', note: 'independent tests: skipped (the ticket named nothing a second agent could test blind)' };
    }

    const destination = path.join(options.workspacePath, BLIND_TEST_FILE);
    await fs.copyFile(blindTestPath, destination);
    try {
      const result = await run(options.testCommand.command, [...options.testCommand.args, BLIND_TEST_FILE], { cwd: options.workspacePath, timeoutMs: options.timeoutMs });
      if (result.exitCode === 0) return { status: 'passed', note: 'independent tests: passed (a second agent wrote tests from the ticket text alone, blind to the code)' };
      return { status: 'failed', note: 'independent tests: FAILED (a second agent, blind to the code, wrote a test from the ticket text that this change does not satisfy)' };
    } finally {
      await fs.rm(destination, { force: true });
    }
  } finally {
    await fs.rm(blindDir, { recursive: true, force: true });
  }
}

