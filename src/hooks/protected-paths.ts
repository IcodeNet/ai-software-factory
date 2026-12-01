import type { Hook } from '../ports/hook';

/**
 * Blocks a pull request whose diff touches a protected path, for example `infra/`. Fail-closed: if the check
 * itself breaks, no PR opens.
 */
export function createProtectedPathsHook(prefixes: string[], timeoutMs = 2_000): Hook {
  return {
    id: 'protected-paths',
    points: ['beforePullRequest'],
    failureMode: 'fail-closed',
    timeoutMs,
    run: async (context) => {
      const touched = changedPaths(context.diff ?? '').filter((file) => prefixes.some((prefix) => file.startsWith(prefix)));
      if (touched.length === 0) return { action: 'continue' };
      return { action: 'block', reason: `diff touches protected paths: ${touched.join(', ')}` };
    },
  };
}

/** Reads the `b/` side of each `diff --git` header, so renames count against their new path. */
export function changedPaths(diff: string): string[] {
  const paths = [...diff.matchAll(/^diff --git a\/\S+ b\/(\S+)$/gm)].map((match) => match[1] ?? '');
  return [...new Set(paths.filter((file) => file.length > 0))];
}
