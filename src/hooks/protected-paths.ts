import type { Hook } from '../ports/hook';
import { parseDiffPaths } from '../lib/diff-paths';

/**
 * Blocks a pull request whose diff touches a protected path, for example `infra/`. Both sides of a rename, copy or
 * delete count. Fail-closed: a diff whose paths cannot be read blocks, and if the check itself breaks, no PR opens.
 */
export function createProtectedPathsHook(prefixes: string[], timeoutMs = 2_000): Hook {
  return {
    id: 'protected-paths',
    points: ['beforePullRequest'],
    failureMode: 'fail-closed',
    timeoutMs,
    run: async (context) => {
      const changed = context.diffPaths ?? parseDiffPaths(context.diff ?? '');
      if (!changed.ok) return { action: 'block', reason: `could not read which files the diff changes, so it is treated as touching protected paths: ${changed.reason}` };
      const touched = changed.paths.filter((file) => prefixes.some((prefix) => file.startsWith(prefix)));
      if (touched.length === 0) return { action: 'continue' };
      return { action: 'block', reason: `diff touches protected paths: ${touched.join(', ')}` };
    },
  };
}
