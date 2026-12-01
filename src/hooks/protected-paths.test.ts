import { describe, expect, it } from 'vitest';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { changedPaths, createProtectedPathsHook } from './protected-paths';

const INFRA_DIFF = 'diff --git a/infra/main.bicep b/infra/main.bicep\n+x\ndiff --git a/src/a.ts b/src/a.ts\n+y';
const SIGNAL = new AbortController().signal;

function contextWith(diff: string) {
  return { point: 'beforePullRequest' as const, workflowId: 'ticket-to-pr', event: { ...makeMockWorkEvent(), redacted: true as const }, diff, annotations: [] };
}

describe('createProtectedPathsHook', () => {
  it('should block when the diff touches a protected prefix', async () => {
    const hook = createProtectedPathsHook(['infra/']);

    await expect(hook.run(contextWith(INFRA_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/main.bicep' });
  });

  it('should continue when the diff touches no protected prefix', async () => {
    const hook = createProtectedPathsHook(['infra/']);

    await expect(hook.run(contextWith('diff --git a/src/a.ts b/src/a.ts\n+y'), SIGNAL)).resolves.toEqual({ action: 'continue' });
  });

  it('should be fail-closed when it is created', () => {
    expect(createProtectedPathsHook(['infra/']).failureMode).toBe('fail-closed');
  });
});

describe('changedPaths', () => {
  it('should list each new path once when the diff has several headers', () => {
    expect(changedPaths(INFRA_DIFF)).toEqual(['infra/main.bicep', 'src/a.ts']);
  });
});
