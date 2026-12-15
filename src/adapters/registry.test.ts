import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config/env';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { breakerFor, buildAgentRunner, buildDecision, buildModels } from './registry';

const BASE = { WEBHOOK_SECRET: 'test-secret-0123456789' };

describe('buildDecision', () => {
  it('should build the keyword adapter alone when nothing is configured', () => {
    const config = loadConfig(BASE);

    expect(buildDecision(config, buildModels(config, makeMockLogger()), makeMockLogger()).id).toBe('keyword');
  });

  it('should append keyword as the last link when a hosted provider is chosen', () => {
    const config = loadConfig({ ...BASE, DECISION_PROVIDER: 'microsoft-decision' });

    expect(buildDecision(config, buildModels(config, makeMockLogger()), makeMockLogger()).id).toBe('microsoft-decision>keyword');
  });

  it('should follow DECISION_CHAIN order when a chain is configured', () => {
    const config = loadConfig({ ...BASE, DECISION_CHAIN: 'jev,local-model,keyword' });

    expect(buildDecision(config, buildModels(config, makeMockLogger()), makeMockLogger()).id).toBe('jev>local-model>keyword');
  });

  it('should fall through to keyword when the first link has no credential', async () => {
    const config = loadConfig({ ...BASE, DECISION_CHAIN: 'jev' });
    const decision = buildDecision(config, buildModels(config, makeMockLogger()), makeMockLogger());

    const result = await decision.decide({ task: 'triage', state: { title: 'Fix typo in README' }, questions: {} });

    expect(result.provider).toBe('keyword');
  });
});

describe('buildModels', () => {
  it('should route each tier to its own adapter when tiers use different providers', async () => {
    const config = loadConfig({ ...BASE, MODEL_LOW_PROVIDER: 'fake', MODEL_HIGH_PROVIDER: 'anthropic' });
    const models = buildModels(config, makeMockLogger());

    const low = await models.complete('hi', { tier: 'low' });

    expect(low.provider).toBe('fake');
    await expect(models.complete('hi', { tier: 'high' })).rejects.toThrow('model provider anthropic unavailable: API key is not set');
  });

  it('should fall back along MODEL_CHAIN_HIGH when the first link is unavailable', async () => {
    const config = loadConfig({ ...BASE, MODEL_CHAIN_HIGH: 'anthropic,fake' });

    const completion = await buildModels(config, makeMockLogger()).complete('hi', { tier: 'high' });

    expect(completion.provider).toBe('fake');
  });
});

describe('breakerFor', () => {
  it('should build no breaker when CIRCUIT_FAILURE_THRESHOLD is left at its default', () => {
    expect(breakerFor('model:low:fake', loadConfig(BASE), makeMockLogger())).toBeUndefined();
  });

  it('should build a closed breaker when a threshold is set', () => {
    const config = loadConfig({ ...BASE, CIRCUIT_FAILURE_THRESHOLD: '2' });

    expect(breakerFor('decision:jev', config, makeMockLogger())?.current).toBe('closed');
  });
});

describe('buildModels with a circuit breaker', () => {
  it('should keep falling back along the chain when the first link is open', async () => {
    const config = loadConfig({ ...BASE, MODEL_CHAIN_HIGH: 'anthropic,fake', CIRCUIT_FAILURE_THRESHOLD: '1' });
    const models = buildModels(config, makeMockLogger());
    await models.complete('hi', { tier: 'high' });

    const completion = await models.complete('hi', { tier: 'high' });

    expect(completion.provider).toBe('fake');
  });
});

describe('buildAgentRunner by role', () => {
  const REQUEST = { agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high' as const };
  const ok = { exitCode: 0, stdout: '', stderr: '' };

  it('should run every role on AGENT_RUNNER when no role setting is given', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex' }), async (command) => (calls.push(command), ok));

    await runner({ ...REQUEST, role: 'review' });
    await runner({ ...REQUEST, role: 'repair' });

    expect(calls).toEqual(['codex', 'codex']);
  });

  it('should run hermes as the main runner when AGENT_RUNNER is hermes', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'hermes' }), async (command) => (calls.push(command), ok));

    await runner({ ...REQUEST, role: 'review' });

    expect(calls).toEqual(['hermes']);
  });

  it('should send a role to its own runner when a role setting is given', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_REVIEW: 'claude-code' }), async (command) => (calls.push(command), ok));

    await runner({ ...REQUEST, role: 'review' });
    await runner({ ...REQUEST, role: 'repair' });

    expect(calls).toEqual(['claude', 'codex']);
  });

  it('should send a plan run to the review runner when only the review role has its own runner', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_REVIEW: 'claude-code' }), async (command) => (calls.push(command), ok));

    await runner({ ...REQUEST, role: 'plan' });

    expect(calls).toEqual(['claude']);
  });

  it('should refuse a plan run without starting it when the review runner cannot be held to a tool list', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_REVIEW: 'hermes' }), async (command) => (calls.push(command), ok));

    const result = await runner({ ...REQUEST, role: 'plan' });

    expect(result).toMatchObject({ status: 'failed', retryable: false, reason: expect.stringContaining('and hermes cannot. Fix: npm run factory -- config set AGENT_RUNNER_REVIEW=claude-code') });
    expect(calls).toEqual([]);
  });

  it('should treat a request with no role as implement when the implement role has its own runner', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_IMPLEMENT: 'claude-code' }), async (command) => (calls.push(command), ok));

    await runner(REQUEST);

    expect(calls).toEqual(['claude']);
  });

  it('should use the default binary for a role runner when AGENT_RUNNER_BIN names the main runner binary', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_BIN: '/opt/codex-custom', AGENT_RUNNER_REVIEW: 'claude-code' }), async (command) => (calls.push(command), ok));

    await runner({ ...REQUEST, role: 'implement' });
    await runner({ ...REQUEST, role: 'review' });

    expect(calls).toEqual(['/opt/codex-custom', 'claude']);
  });

  it('should keep the main runner binary override when no role setting is given', async () => {
    const calls: string[] = [];
    const runner = buildAgentRunner(loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_BIN: '/opt/codex-custom' }), async (command) => (calls.push(command), ok));

    await runner(REQUEST);

    expect(calls).toEqual(['/opt/codex-custom']);
  });
});

describe('buildAgentRunner key isolation', () => {
  const REQUEST = { agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'high' as const };
  const ok = { exitCode: 0, stdout: '', stderr: '' };

  it('should give the reviewer runner no gateway secret when the main runner differs', async () => {
    const seen: Array<{ command: string; env: NodeJS.ProcessEnv | undefined }> = [];
    const config = loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_REVIEW: 'claude-code', MODEL_HIGH_API_KEY: 'invented-model-key-0123456789' });
    const runner = buildAgentRunner(config, async (command, _args, options) => (seen.push({ command, env: options.env }), ok));

    await runner({ ...REQUEST, role: 'review' });

    expect(Object.keys(seen[0]?.env ?? {}).sort()).toEqual(['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'HOME', 'LANG', 'PATH']);
    expect(JSON.stringify(seen[0]?.env)).not.toContain(BASE.WEBHOOK_SECRET);
  });

  it('should not give the codex runner the claude key when a role uses claude-code', async () => {
    const seen: Array<{ command: string; env: NodeJS.ProcessEnv | undefined }> = [];
    const config = loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_RUNNER_REVIEW: 'claude-code', MODEL_HIGH_API_KEY: 'invented-model-key-0123456789' });
    const runner = buildAgentRunner(config, async (command, _args, options) => (seen.push({ command, env: options.env }), ok));

    await runner({ ...REQUEST, role: 'implement' });

    expect(Object.keys(seen[0]?.env ?? {})).not.toContain('ANTHROPIC_API_KEY');
  });
});
