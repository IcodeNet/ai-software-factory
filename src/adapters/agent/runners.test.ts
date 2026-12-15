import { describe, expect, it, vi } from 'vitest';
import { claudeCodeArgs, codexArgs, codexSandbox, createClaudeCodeRunner, createCodexRunner, createHermesRunner, createScionRunner, createScriptedRunner, hermesArgs, toAgentRunResult, unreportedUsage } from './runners';
import { workspacePathFor } from './workspace-path';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TIERS = {
  low: { provider: 'ollama', url: 'http://ollama:11434/v1', model: 'qwen2.5-coder:1.5b-instruct', apiKey: undefined },
  high: { provider: 'anthropic', url: 'https://api.anthropic.com', model: 'big', apiKey: 'tier-key' },
};

const GATEWAY_ENV = { PATH: '/usr/bin', HOME: '/home/app', WEBHOOK_SECRET: 'should-not-leak', VCS_TOKEN: 'should-not-leak' };

describe('createCodexRunner', () => {
  it('should run codex in OSS mode with only PATH, HOME, LANG and the local endpoint', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    await run({ agentName: 'agent-proj-1', taskInstruction: 'fix "it"; rm -rf /', workspacePath: '/w', tier: 'low' });

    expect(runner).toHaveBeenCalledWith(
      'codex',
      ['exec', '--oss', '--local-provider', 'ollama', '-m', 'qwen2.5-coder:1.5b-instruct', '--sandbox', 'workspace-write', '--skip-git-repo-check', '--json', '-C', '/w', 'fix "it"; rm -rf /'],
      { cwd: '/w', env: { PATH: '/usr/bin', HOME: '/home/app', LANG: 'C.UTF-8', CODEX_OSS_BASE_URL: 'http://ollama:11434/v1' }, timeoutMs: 1000 },
    );
  });

  it('should return a retryable failure when the runner exits with an error', async () => {
    const runner = vi.fn(async () => ({ exitCode: 2, stdout: '', stderr: 'no model' }));
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    await expect(run({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'low' })).resolves.toEqual({ status: 'failed', reason: 'codex exec exited with 2: no model', retryable: true });
  });

  it('should return ok when the runner exits cleanly', async () => {
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })), GATEWAY_ENV);

    await expect(run({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'low' })).resolves.toEqual({ status: 'ok' });
  });

  it('should hand the request output callback and signal to the command runner when they are set', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const onOutput = vi.fn();
    const signal = new AbortController().signal;

    await createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV)({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'low', onOutput, signal });

    expect(runner).toHaveBeenCalledWith('codex', expect.any(Array), expect.objectContaining({ onOutput, signal }));
  });
});

describe('codexArgs', () => {
  it('should pass the task as one argument when it contains shell characters', () => {
    expect(codexArgs({ agentName: 'a', taskInstruction: '$(whoami)', workspacePath: '/w', tier: 'high' }, TIERS.high).at(-1)).toBe('$(whoami)');
  });
});

describe('createScriptedRunner', () => {
  it('should copy the files for each attempt into the worktree when called repeatedly', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scripted-'));
    fs.mkdirSync(path.join(root, 'script', '1'), { recursive: true });
    fs.writeFileSync(path.join(root, 'script', '1', 'a.txt'), 'first');
    fs.mkdirSync(path.join(root, 'work'));
    const run = createScriptedRunner(path.join(root, 'script'));

    await run({ agentName: 'a', taskInstruction: 't', workspacePath: path.join(root, 'work'), tier: 'low' });
    await run({ agentName: 'a', taskInstruction: 't', workspacePath: path.join(root, 'work'), tier: 'low' });

    expect(fs.readFileSync(path.join(root, 'work', 'a.txt'), 'utf8')).toBe('first');
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('workspacePathFor', () => {
  it('should place the worktree under .scion/agents when given a ticket id', () => {
    expect(workspacePathFor('/repo', 'PROJ-1')).toBe('/repo/.scion/agents/proj-1');
  });
});

describe('codexSandbox', () => {
  it('should keep the workspace-write sandbox when no persona tools are given', () => {
    expect(codexSandbox({})).toBe('workspace-write');
  });

  it('should switch to the read-only sandbox when the persona may not write files', () => {
    expect(codexSandbox({ allowedTools: ['read-file', 'search-code'] })).toBe('read-only');
  });

  it('should keep the workspace-write sandbox when the persona may write files', () => {
    expect(codexSandbox({ allowedTools: ['read-file', 'write-file'] })).toBe('workspace-write');
  });
});

describe('claudeCodeArgs', () => {
  it('should pass no tools flag when no persona tools are given', () => {
    expect(claudeCodeArgs({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high' }, TIERS.high)).toEqual(['-p', 't', '--permission-mode', 'acceptEdits', '--model', 'big', '--output-format', 'stream-json', '--verbose']);
  });

  it('should map persona tools onto built-in tool names when persona tools are given', () => {
    expect(claudeCodeArgs({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high', allowedTools: ['read-file', 'write-file', 'search-code', 'run-verify'] }, TIERS.high).slice(-2)).toEqual(['--tools', 'Read,Edit,Write,Grep,Glob']);
  });

  it('should turn every built-in tool off when the persona has no tools', () => {
    expect(claudeCodeArgs({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'low', allowedTools: [] }, TIERS.low).slice(-2)).toEqual(['--tools', '']);
  });
});

describe('claudeCodeArgs sessions', () => {
  const base = { agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high' as const };

  it('should name the session when the first edit starts it', () => {
    expect(claudeCodeArgs({ ...base, session: { id: 'sid-1', resume: false } }, TIERS.high).slice(-2)).toEqual(['--session-id', 'sid-1']);
  });

  it('should resume the session when a repair continues it', () => {
    expect(claudeCodeArgs({ ...base, session: { id: 'sid-1', resume: true } }, TIERS.high).slice(-2)).toEqual(['--resume', 'sid-1']);
  });

  it('should add no session flag when no session is asked for', () => {
    expect(claudeCodeArgs(base, TIERS.high)).not.toContain('--resume');
  });
});

describe('createScionRunner', () => {
  it('should not add a tool flag when persona tools are given', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const run = createScionRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    await run({ agentName: 'agent-proj-1', taskInstruction: 't', workspacePath: '/w', tier: 'low', allowedTools: ['read-file'] });

    expect(runner).toHaveBeenCalledWith('scion', ['--non-interactive', 'start', 'agent-proj-1', 't', '-w', '/w'], expect.objectContaining({ cwd: '/w' }));
  });
});

describe('hermesArgs', () => {
  it('should run one-shot with the task as the prompt, the workspace as --in, --yolo, and a usage report file', () => {
    expect(hermesArgs({ agentName: 'agent-proj-1', taskInstruction: 'fix the bug', workspacePath: '/w', tier: 'low', allowedTools: ['read-file'] }, '/tmp/u.json')).toEqual(['-z', 'fix the bug', '--in', '/w', '--yolo', '--usage-file', '/tmp/u.json']);
  });
});

/** Writes the report the way `hermes --usage-file` does, then answers like a finished one-shot run. */
function hermesWritingReport(report: string) {
  return vi.fn(async (_command: string, args: string[]) => {
    fs.writeFileSync(args[args.indexOf('--usage-file') + 1] ?? '', report);
    return { exitCode: 0, stdout: 'done', stderr: '' };
  });
}

describe('createHermesRunner', () => {
  const request = { agentName: 'agent-proj-1', taskInstruction: 't', workspacePath: '/w', tier: 'low' as const };

  it('should call the configured hermes binary in the workspace directory', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const run = createHermesRunner({ bin: '/custom/hermes', timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    await run(request);

    expect(runner).toHaveBeenCalledWith('/custom/hermes', expect.arrayContaining(['-z', 't', '--in', '/w', '--yolo', '--usage-file']), expect.objectContaining({ cwd: '/w' }));
  });

  it('should return the tokens, model, provider and cost from the usage report when the run finishes', async () => {
    const report = JSON.stringify({ estimated_cost_usd: 0.128001, input_tokens: 25161, output_tokens: 110, cache_read_tokens: 0, cache_write_tokens: 25157, model: 'claude-opus-5-5', provider: 'anthropic' });
    const run = createHermesRunner({ timeoutMs: 1000, tiers: TIERS }, hermesWritingReport(report), GATEWAY_ENV);

    const result = await run(request);

    expect(result).toEqual({ status: 'ok', usage: { runner: 'hermes', provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 4, outputTokens: 110, cacheTokens: 25157, reportedUsd: 0.128001 } });
  });

  it('should report unreported usage when hermes wrote no report', async () => {
    const run = createHermesRunner({ timeoutMs: 1000, tiers: TIERS }, vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' })), GATEWAY_ENV);

    expect(await run(request)).toEqual({ status: 'ok', usage: unreportedUsage('hermes') });
  });

  it('should delete the report folder after the run', async () => {
    const runner = hermesWritingReport('{}');
    const run = createHermesRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    await run(request);
    const args = runner.mock.calls[0]?.[1] ?? [];

    expect(fs.existsSync(path.dirname(args[args.indexOf('--usage-file') + 1] ?? ''))).toBe(false);
  });
});

describe('agent usage per runner', () => {
  const request = { agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high' as const };

  it('should return the usage and cost from the stream when claude-code finishes', async () => {
    const stdout = ['{"type":"system"}', JSON.stringify({ type: 'result', result: 'OK', total_cost_usd: 0.01, usage: { input_tokens: 2, cache_read_input_tokens: 40, output_tokens: 4 }, modelUsage: { big: {} } })].join('\n');
    const run = createClaudeCodeRunner({ timeoutMs: 1000, tiers: TIERS }, vi.fn(async () => ({ exitCode: 0, stdout, stderr: '' })), GATEWAY_ENV);

    expect(await run({ ...request, captureOutput: true })).toEqual({ status: 'ok', output: 'OK', usage: { runner: 'claude-code', provider: 'anthropic', model: 'big', inputTokens: 2, outputTokens: 4, cacheTokens: 40, reportedUsd: 0.01 } });
  });

  it('should return token counts priced under ollama when codex finishes', async () => {
    const stdout = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } });
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, vi.fn(async () => ({ exitCode: 0, stdout, stderr: '' })), GATEWAY_ENV);

    expect(await run({ ...request, tier: 'low' })).toEqual({ status: 'ok', usage: { runner: 'codex', provider: 'ollama', model: 'qwen2.5-coder:1.5b-instruct', inputTokens: 60, outputTokens: 7, cacheTokens: 40 } });
  });

  it('should report unreported usage when scion finishes, so the run is never shown as free', async () => {
    const run = createScionRunner({ timeoutMs: 1000, tiers: TIERS }, vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' })), GATEWAY_ENV);

    expect(await run(request)).toEqual({ status: 'ok', usage: unreportedUsage('scion') });
  });

  it('should report no usage when the agent run fails', async () => {
    const run = createClaudeCodeRunner({ timeoutMs: 1000, tiers: TIERS }, vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: 'boom' })), GATEWAY_ENV);

    expect(await run(request)).toEqual({ status: 'failed', reason: 'claude -p exited with 1: boom', retryable: true });
  });
});

describe('toAgentRunResult', () => {
  it('should return a timeout when the process ran past its limit', () => {
    expect(toAgentRunResult('codex exec', { exitCode: 143, stdout: '', stderr: '', timedOut: true }, 1000)).toEqual({ status: 'timed_out', reason: 'codex exec ran past 1000ms' });
  });

  it('should return a final failure when the binary could not start', () => {
    expect(toAgentRunResult('codex exec', { exitCode: 1, stdout: '', stderr: 'spawn codex ENOENT', spawnFailed: true }, 1000)).toEqual({ status: 'failed', reason: 'codex exec could not start: spawn codex ENOENT', retryable: false, notStarted: true });
  });

  it('should return a final failure when the workflow aborted the run', () => {
    expect(toAgentRunResult('claude -p', { exitCode: 143, stdout: '', stderr: '', aborted: true }, 1000)).toEqual({ status: 'failed', reason: 'claude -p was stopped by the workflow', retryable: false });
  });
});

describe('captured agent output', () => {
  it('should return the final text when the caller asks for it', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: 'thinking...\nFINAL ANSWER', stderr: '' }));
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    const result = await run({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high', captureOutput: true });

    expect(result).toEqual({ status: 'ok', output: 'thinking...\nFINAL ANSWER' });
  });

  it('should leave the text out when the caller does not ask for it', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: 'secret-looking text', stderr: '' }));
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    const result = await run({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high' });

    expect(result).toEqual({ status: 'ok' });
  });

  it('should keep only the last 20000 characters when the output is longer', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: `${'a'.repeat(30_000)}END`, stderr: '' }));
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    const result = await run({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high', captureOutput: true });

    expect(result.status === 'ok' ? [result.output?.length, result.output?.endsWith('END')] : []).toEqual([20000, true]);
  });

  it('should return the failure and no text when the run fails', async () => {
    const runner = vi.fn(async () => ({ exitCode: 2, stdout: 'partial', stderr: 'boom' }));
    const run = createCodexRunner({ timeoutMs: 1000, tiers: TIERS }, runner, GATEWAY_ENV);

    const result = await run({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high', captureOutput: true });

    expect(result).toEqual({ status: 'failed', reason: 'codex exec exited with 2: boom', retryable: true });
  });
});

describe('createClaudeCodeRunner', () => {
  const PROXY_TIERS = { low: { provider: 'anthropic', url: 'https://proxy.example/litellm', model: 'm-low', apiKey: 'low-key' }, high: { provider: 'anthropic', url: '', model: 'm-high', apiKey: 'high-key' } };
  const call = async (tier: 'low' | 'high') => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    await createClaudeCodeRunner({ timeoutMs: 1000, tiers: PROXY_TIERS }, runner, GATEWAY_ENV)({ agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier });
    return (runner.mock.calls[0] as unknown as [string, string[], { env: Record<string, string> }])[2].env;
  };

  it('should pass the tier address so a key for a proxy host reaches that host', async () => {
    expect(await call('low')).toEqual({ PATH: '/usr/bin', HOME: '/home/app', LANG: 'C.UTF-8', ANTHROPIC_API_KEY: 'low-key', ANTHROPIC_BASE_URL: 'https://proxy.example/litellm' });
  });

  it('should leave the address out when the tier has none', async () => {
    expect(await call('high')).toEqual({ PATH: '/usr/bin', HOME: '/home/app', LANG: 'C.UTF-8', ANTHROPIC_API_KEY: 'high-key' });
  });
});
