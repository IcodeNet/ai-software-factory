import { vi } from 'vitest';
import type { Hook } from '../../ports/hook';

/** A fail-open hook on every point that lets each run continue. */
export function makeMockHook(overrides: Partial<Hook> = {}): Hook {
  return {
    id: 'test-hook',
    points: ['beforeTriage', 'afterTriage', 'beforeAgentRun', 'afterVerify', 'beforeReview', 'beforePullRequest', 'afterOutcome'],
    failureMode: 'fail-open',
    timeoutMs: 1_000,
    run: vi.fn(async () => ({ action: 'continue' as const })),
    ...overrides,
  };
}
