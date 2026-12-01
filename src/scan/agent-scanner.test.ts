import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCommand } from '../lib/run-command';
import type { AgentRequest, AgentRunResult } from '../ports/agent-runner';
import { ScannerUnavailableError } from '../ports/scanner';
import { createAgentScanner, improvementPrompt } from './agent-scanner';

const FINDING = { fingerprint: 'cost/limit-test', title: 'Add a test for the limit edge', body: 'Cover spend equal to the limit in src/cost/limit.test.ts.', severity: 'low', file: 'src/cost/limit.ts' };

function makeRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-scanner-'));
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args], { cwd: repo, stdio: 'ignore' });
  fs.writeFileSync(path.join(repo, 'a.js'), 'one\n');
  git('init', '-b', 'main');
  git('add', '-A');
  git('commit', '-m', 'seed');
  return repo;
}

function scannerAnswering(result: AgentRunResult, sideEffect: (request: AgentRequest) => void = () => {}) {
  const runAgent = vi.fn(async (request: AgentRequest) => {
    sideEffect(request);
    return result;
  });
  return { runAgent, scanner: createAgentScanner({ runAgent, maxFindings: 3, persona: 'improver', runCommand }) };
}

describe('createAgentScanner', () => {
  it('should run the agent read-only in the repository with the improver persona and capture its answer', async () => {
    const { runAgent, scanner } = scannerAnswering({ status: 'ok', output: '' });

    await scanner.scan(makeRepo());

    expect(runAgent.mock.calls[0]?.[0]).toMatchObject({ persona: 'improver', role: 'review', captureOutput: true, taskInstruction: improvementPrompt(3) });
  });

  it('should return each valid JSON line as a finding and count the rest as rejected', async () => {
    const { scanner } = scannerAnswering({ status: 'ok', output: `Here you go:\n${JSON.stringify(FINDING)}\n{"title":"no fingerprint"}` });

    expect(await scanner.scan(makeRepo())).toEqual({ findings: [FINDING], rejected: 2 });
  });

  it('should keep no more than the asked-for number of findings', async () => {
    const lines = [1, 2, 3, 4, 5].map((n) => JSON.stringify({ ...FINDING, fingerprint: `f/${n}` })).join('\n');
    const { scanner } = scannerAnswering({ status: 'ok', output: lines });

    expect((await scanner.scan(makeRepo())).findings).toHaveLength(3);
  });

  it('should fail the scan with the reason when the agent run fails', async () => {
    const { scanner } = scannerAnswering({ status: 'failed', reason: 'spending limit reached', retryable: false });

    await expect(scanner.scan(makeRepo())).rejects.toThrow(new ScannerUnavailableError('agent', 'the agent did not finish: spending limit reached'));
  });

  it('should not start the agent when the scan was cancelled first', async () => {
    const { runAgent, scanner } = scannerAnswering({ status: 'ok', output: '' });

    await expect(scanner.scan('/repo', AbortSignal.abort())).rejects.toThrow(ScannerUnavailableError);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it('should run the agent in a throwaway copy, so an edit never reaches the repository and the copy is removed', async () => {
    const repo = makeRepo();
    const seen: string[] = [];
    const { scanner } = scannerAnswering({ status: 'ok', output: '' }, (request) => {
      seen.push(request.workspacePath);
      fs.writeFileSync(path.join(request.workspacePath, 'a.js'), 'edited\n');
    });

    await scanner.scan(repo);

    expect({ inRepo: seen[0] === repo, original: fs.readFileSync(path.join(repo, 'a.js'), 'utf8'), copyLeft: fs.existsSync(seen[0] ?? '') }).toEqual({ inRepo: false, original: 'one\n', copyLeft: false });
  });
});
