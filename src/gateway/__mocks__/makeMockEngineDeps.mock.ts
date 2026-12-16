import { vi } from 'vitest';
import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import { AGENT_RUN_OK } from '../../ports/agent-runner';
import type { EngineDeps, RetryContext } from '../engine';
import type { VerificationResult } from '../verify';

export const FAILING_RUN: VerificationResult = { passed: false, output: "src/a.ts(1,1): error TS2304: Cannot find name 'foo'." };
export const PASSING_RUN: VerificationResult = { passed: true, output: 'all tests passed' };

export function makeMockRetryContext(overrides: Partial<RetryContext> = {}): RetryContext {
  return {
    ticketId: 'PROJ-1',
    acceptanceCriteria: 'Adds a greet() helper',
    workspacePath: '/repo/.worktrees/proj-1',
    agentName: 'agent-proj-1',
    maxAttempts: 3,
    ...overrides,
  };
}

/** Defaults describe a run that passes and is approved on the first attempt. */
export function makeMockEngineDeps(overrides: Partial<EngineDeps> = {}): EngineDeps {
  return {
    launchAgent: vi.fn(async () => AGENT_RUN_OK),
    verify: vi.fn(async () => PASSING_RUN),
    classifyFailure: vi.fn(async () => 'low_fix' as const),
    review: vi.fn(async () => ({ approved: true, feedback: 'Criteria match 95.0%, flaw risk 1.0%.', provider: 'microsoft-decision' })),
    diff: vi.fn(async () => 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+export const greet = () => "hi";'),
    distil: vi.fn(async () => undefined),
    logger: makeMockLogger(),
    ...overrides,
  };
}
