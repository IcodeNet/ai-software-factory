import { vi } from 'vitest';
import { AGENT_RUN_OK, type AgentRequest, type AgentRunResult } from '../../../ports/agent-runner';

/** An agent that takes `ticks * tickMs` in total but prints after every tick, so only an idle limit can tell it apart from a hung one. */
export function makeMockChattyAgentRunner(ticks: number, tickMs: number) {
  return vi.fn(async (request: AgentRequest): Promise<AgentRunResult> => {
    for (let tick = 0; tick < ticks; tick++) {
      request.onOutput?.();
      await new Promise((resolve) => setTimeout(resolve, tickMs));
    }
    return AGENT_RUN_OK;
  });
}
