import type { PersonaGit } from '../persona-proposals';

/** A fake set of git answers for the persona dry run; every repository question answers `repo` unless `outside` names the folder. */
export function makeMockPersonaGit(options: { repo: string; outside?: string; landedAt?: string; triedBefore?: boolean; remoteBranches?: string[]; openPullRequest?: string | 'none' | 'unknown' }): PersonaGit & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    repositoryOf: (dir) => {
      asked.push(`repositoryOf ${dir}`);
      return Promise.resolve(options.outside !== undefined && dir.startsWith(options.outside) ? options.outside : options.repo);
    },
    landedAt: () => Promise.resolve(options.landedAt),
    triedBefore: () => Promise.resolve(options.triedBefore ?? false),
    remoteBranches: () => Promise.resolve(options.remoteBranches ?? []),
    openPullRequest: () => Promise.resolve(options.openPullRequest ?? 'none'),
  };
}
