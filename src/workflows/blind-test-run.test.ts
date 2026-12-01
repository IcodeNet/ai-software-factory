import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import type { AgentRunResult, AgentRunnerPort } from '../ports/agent-runner';
import { runBlindTests } from './blind-test-run';

const ITEM = { id: 'T-1', title: 'Add a sum helper', description: 'sum(a, b) returns a + b.', acceptanceCriteria: '' };
const OPTIONS = { agentName: 'blind-tester', tier: 'low' as const, workspacePath: '', testCommand: { command: 'true', args: [] }, timeoutMs: 5000 };

async function withWorkspace<T>(fn: (workspacePath: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'factory-blind-test-'));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe('runBlindTests', () => {
  it('should report skipped when the blind agent run itself does not finish', async () => {
    const runAgent = vi.fn(async (): Promise<AgentRunResult> => ({ status: 'failed', reason: 'no model', retryable: false }));
    const run = vi.fn();

    const result = await withWorkspace((workspacePath) => runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath }));

    expect(result).toEqual({ status: 'skipped', note: 'independent tests: skipped (the blind test writer did not finish: failed)' });
    expect(run).not.toHaveBeenCalled();
  });

  it('should report skipped when the blind agent writes no test file', async () => {
    const runAgent = vi.fn(async (): Promise<AgentRunResult> => ({ status: 'ok' }));
    const run = vi.fn();

    const result = await withWorkspace((workspacePath) => runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath }));

    expect(result).toEqual({ status: 'skipped', note: 'independent tests: skipped (the ticket named nothing a second agent could test blind)' });
    expect(run).not.toHaveBeenCalled();
  });

  it('should pass the blind agent a request for the blind test file, in an empty folder', async () => {
    let seenFiles: string[] | undefined;
    const runAgent = vi.fn<AgentRunnerPort>(async (request) => {
      seenFiles = await fs.readdir(request.workspacePath);
      return { status: 'ok' };
    });
    const run = vi.fn();

    await withWorkspace((workspacePath) => runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath }));

    expect(runAgent).toHaveBeenCalledTimes(1);
    const request = runAgent.mock.calls[0]![0];
    expect(request.agentName).toBe('blind-tester');
    expect(request.taskInstruction).toContain('Ticket T-1: Add a sum helper');
    expect(seenFiles).toEqual([]);
  });

  it('should copy the written test into the real worktree, run it, then remove the copy', async () => {
    const copiedInto: string[] = [];
    const runAgent = vi.fn<AgentRunnerPort>(async (request) => {
      await fs.writeFile(path.join(request.workspacePath, 'blind.test.ts'), 'it("x", () => {});');
      return { status: 'ok' };
    });
    const run = vi.fn(async (_command: string, _args: string[], options: { cwd: string }) => {
      copiedInto.push(await fs.readdir(options.cwd).then((files) => files.join(',')));
      return { exitCode: 0, stdout: '', stderr: '' };
    });

    const result = await withWorkspace((workspacePath) => runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath }));

    expect(result.status).toBe('passed');
    expect(copiedInto[0]).toContain('blind.test.ts');
    expect(run).toHaveBeenCalledWith('true', ['blind.test.ts'], expect.objectContaining({ timeoutMs: 5000 }));
  });

  it('should report failed, not throw or repair, when the independent test does not pass', async () => {
    const runAgent = vi.fn<AgentRunnerPort>(async (request) => {
      await fs.writeFile(path.join(request.workspacePath, 'blind.test.ts'), 'it("x", () => { throw new Error("no"); });');
      return { status: 'ok' };
    });
    const run = vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'FAIL' }));

    const result = await withWorkspace((workspacePath) => runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath }));

    expect(result).toEqual({ status: 'failed', note: 'independent tests: FAILED (a second agent, blind to the code, wrote a test from the ticket text that this change does not satisfy)' });
  });

  it('should remove the copied test file from the worktree even when running it throws', async () => {
    const runAgent = vi.fn<AgentRunnerPort>(async (request) => {
      await fs.writeFile(path.join(request.workspacePath, 'blind.test.ts'), 'it("x", () => {});');
      return { status: 'ok' };
    });
    const run = vi.fn(async () => {
      throw new Error('runner crashed');
    });

    await withWorkspace(async (workspacePath) => {
      await expect(runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath })).rejects.toThrow('runner crashed');

      expect(await fs.readdir(workspacePath)).toEqual([]);
    });
  });

  it('should leave nothing behind in the system temp folder once it is done', async () => {
    const before = await fs.readdir(os.tmpdir());
    const runAgent = vi.fn<AgentRunnerPort>(async () => ({ status: 'ok' }));
    const run = vi.fn();

    await withWorkspace((workspacePath) => runBlindTests(ITEM, runAgent, run, { ...OPTIONS, workspacePath }));

    const after = await fs.readdir(os.tmpdir());
    expect(after.filter((name) => name.startsWith('factory-blind-'))).toEqual(before.filter((name) => name.startsWith('factory-blind-')));
  });
});
