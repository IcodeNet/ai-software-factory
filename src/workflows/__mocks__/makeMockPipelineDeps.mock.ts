import { vi } from 'vitest';
import { makeMockEngineDeps } from '../../gateway/__mocks__/makeMockEngineDeps.mock';
import { makeMockLogger } from '../../logging/__mocks__/makeMockLogger.mock';
import type { Episode } from '../../memory/sqlite-store';
import type { PipelineDeps } from '../ticket-to-pr';

export const MOCK_LESSON: Episode = {
  id: 'ep-1',
  category: 'test_failure_self_healed',
  triggerSignature: 'TS2307',
  contextSummary: 'Ticket PROJ-0',
  failureReason: 'Missing module',
  remedy: 'Create the module first',
};

/** Defaults describe a ticket that triages to low, passes first time and opens a PR. */
export function makeMockPipelineDeps(overrides: Partial<PipelineDeps> = {}): PipelineDeps {
  const { diff: _diff, ...engine } = makeMockEngineDeps();
  return {
    ...engine,
    logger: makeMockLogger(),
    triage: vi.fn(async () => ({ needsCode: true, routing: 'low' as const, confidence: 0.9, provider: 'keyword', needsHuman: false })),
    memory: { retrieveRelevantMemories: vi.fn(() => [MOCK_LESSON]) },
    workspace: {
      create: vi.fn(async () => undefined),
      createFromBranch: vi.fn(async () => undefined),
      diffAgainstBase: vi.fn(async () => 'diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+x'),
      commitAll: vi.fn(async () => true),
      push: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    },
    workspacePathFor: () => '/repo/.worktrees/proj-1',
    openPullRequest: vi.fn(async () => 'https://git.example.test/org/repo/pull/1'),
    maxAttempts: 3,
    ...overrides,
  };
}
