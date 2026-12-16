import { describe, expect, it } from 'vitest';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { createProtectedPathsHook } from './protected-paths';

const INFRA_DIFF = 'diff --git a/infra/main.bicep b/infra/main.bicep\n@@ -0,0 +1 @@\n+x\ndiff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+y';
const SPACED_DIFF = 'diff --git a/infra/my file.bicep b/infra/my file.bicep\nindex 1111111..2222222 100644\n--- a/infra/my file.bicep\t\n+++ b/infra/my file.bicep\t\n@@ -1 +1 @@\n-a\n+b\n';
const QUOTED_DIFF = 'diff --git "a/infra/caf\\303\\251.bicep" "b/infra/caf\\303\\251.bicep"\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ "b/infra/caf\\303\\251.bicep"\n@@ -0,0 +1 @@\n+a\n';
const RENAME_IN_DIFF = 'diff --git a/src/main.bicep b/infra/main.bicep\nsimilarity index 100%\nrename from src/main.bicep\nrename to infra/main.bicep\n';
const RENAME_OUT_DIFF = 'diff --git a/infra/main.bicep b/src/main.bicep\nsimilarity index 100%\nrename from infra/main.bicep\nrename to src/main.bicep\n';
const DELETE_DIFF = 'diff --git a/infra/old.bicep b/infra/old.bicep\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/infra/old.bicep\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n';
const BINARY_DIFF = 'diff --git a/infra/key.bin b/infra/key.bin\nnew file mode 100644\nindex 0000000..8835708\nBinary files /dev/null and b/infra/key.bin differ\n';
const MODE_DIFF = 'diff --git a/infra/run.sh b/infra/run.sh\nold mode 100644\nnew mode 100755\n';
const CRLF_DIFF = 'diff --git a/infra/main.bicep b/infra/main.bicep\r\n--- a/infra/main.bicep\r\n+++ b/infra/main.bicep\r\n@@ -1 +1 @@\r\n+x\r\n';
const UNREADABLE_DIFF = 'diff --git c/infra/main.bicep i/infra/main.bicep\nold mode 100644\nnew mode 100755\n';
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

    await expect(hook.run(contextWith('diff --git a/src/a.ts b/src/a.ts\n@@ -0,0 +1 @@\n+y'), SIGNAL)).resolves.toEqual({ action: 'continue' });
  });

  it('should block when the protected file name has spaces', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(SPACED_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/my file.bicep' });
  });

  it('should block when git quoted a non-ASCII protected file name', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(QUOTED_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/café.bicep' });
  });

  it('should block when a file is renamed into a protected path', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(RENAME_IN_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/main.bicep' });
  });

  it('should block when a file is renamed out of a protected path', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(RENAME_OUT_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/main.bicep' });
  });

  it('should block when a protected file is deleted', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(DELETE_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/old.bicep' });
  });

  it('should block when a protected binary file is added', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(BINARY_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/key.bin' });
  });

  it('should block when only the mode of a protected file changed', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(MODE_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/run.sh' });
  });

  it('should block when the diff has CRLF line endings', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(CRLF_DIFF), SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/main.bicep' });
  });

  it('should block with a plain reason when a diff header cannot be read', async () => {
    await expect(createProtectedPathsHook(['infra/']).run(contextWith(UNREADABLE_DIFF), SIGNAL)).resolves.toEqual({
      action: 'block',
      reason: 'could not read which files the diff changes, so it is treated as touching protected paths: cannot read the paths in "diff --git c/infra/main.bicep i/infra/main.bicep"',
    });
  });

  it('should use the paths the runner read when the context has them', async () => {
    const context = { ...contextWith('[redacted]'), diffPaths: { ok: true as const, paths: ['infra/main.bicep'] } };

    await expect(createProtectedPathsHook(['infra/']).run(context, SIGNAL)).resolves.toEqual({ action: 'block', reason: 'diff touches protected paths: infra/main.bicep' });
  });

  it('should be fail-closed when it is created', () => {
    expect(createProtectedPathsHook(['infra/']).failureMode).toBe('fail-closed');
  });
});
