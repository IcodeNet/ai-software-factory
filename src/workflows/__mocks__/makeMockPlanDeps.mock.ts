import { vi } from 'vitest';
import { defaultPersonasDir, loadPersonas } from '../../personas/loader';
import type { AgentRequest, AgentRunResult } from '../../ports/agent-runner';
import type { PipelineDeps } from '../ticket-to-pr';
import { makeMockPipelineDeps } from './makeMockPipelineDeps.mock';

export const MOCK_PLAN_JSON = '{"steps": [{"summary": "Add greet() and mail ada@example.test", "files": ["src/greet.ts"]}], "risks": ["No test yet"]}';
const REGISTRY = loadPersonas({ defaultsDir: defaultPersonasDir() });
const CODE_DIFF = 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+x';

/** The planner answers with `plannerOutputs` in turn; every other run edits as usual. */
export function makeMockPlanDeps(plannerOutputs: readonly string[], overrides: Partial<PipelineDeps> = {}, plannerChanges: readonly string[] = []): PipelineDeps {
  const outputs = [...plannerOutputs];
  const base = makeMockPipelineDeps();
  return makeMockPipelineDeps({
    personas: REGISTRY,
    launchAgent: vi.fn(async (request: AgentRequest): Promise<AgentRunResult> => (request.role === 'plan' ? { status: 'ok', output: outputs.shift() ?? '' } : { status: 'ok' })),
    workspace: { ...base.workspace, createReadOnly: vi.fn(async () => 'abc123'), readOnlyChanges: vi.fn(async () => [...plannerChanges]), diffAgainstBase: vi.fn(async () => CODE_DIFF) },
    ...overrides,
  });
}

/** The agent requests a run made with the given role, in order. */
export function agentCalls(deps: PipelineDeps, role: AgentRequest['role']): AgentRequest[] {
  return vi.mocked(deps.launchAgent).mock.calls.map(([request]) => request).filter((request) => request.role === role);
}
