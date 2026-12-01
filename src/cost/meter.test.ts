import { describe, expect, it, vi } from 'vitest';
import type { AgentRunResult, AgentUsage } from '../ports/agent-runner';
import { meterAgent } from './meter';

const USAGE: AgentUsage = { runner: 'codex', provider: 'ollama', model: 'm', inputTokens: 1, outputTokens: 2, cacheTokens: 0 };
const REQUEST = { agentName: 'a', taskInstruction: 't', workspacePath: '/w', tier: 'low' as const };

describe('meterAgent', () => {
  it('should record the usage and pass the result through when the run reports usage', async () => {
    const recorder = { recordAgent: vi.fn() };
    const result: AgentRunResult = { status: 'ok', usage: USAGE };

    const returned = await meterAgent(async () => result, recorder)(REQUEST);

    expect({ returned, calls: recorder.recordAgent.mock.calls }).toEqual({ returned: result, calls: [[USAGE]] });
  });

  it('should record nothing when the run failed', async () => {
    const recorder = { recordAgent: vi.fn() };

    await meterAgent(async () => ({ status: 'failed', reason: 'x', retryable: true }), recorder)(REQUEST);

    expect(recorder.recordAgent).not.toHaveBeenCalled();
  });
});
