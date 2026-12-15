import fs from 'node:fs';
import path from 'node:path';
import type { ProposalVcs } from '../open-pr';

/** A fake code host: `create` puts `baseFile` in the worktree as the base branch's copy; every call is recorded. */
export function makeMockProposalVcs(options: { relativeFile: string; baseFile: string; extraChanged?: string[] }): { vcs: ProposalVcs; calls: string[]; written: () => string | undefined } {
  const calls: string[] = [];
  let written: string | undefined;
  const vcs: ProposalVcs = {
    create: (worktree, branch) => {
      calls.push(`create ${branch}`);
      fs.mkdirSync(path.dirname(path.join(worktree, options.relativeFile)), { recursive: true });
      fs.writeFileSync(path.join(worktree, options.relativeFile), options.baseFile);
      return Promise.resolve();
    },
    changedFiles: (worktree) => {
      written = fs.readFileSync(path.join(worktree, options.relativeFile), 'utf8');
      return Promise.resolve([options.relativeFile, ...(options.extraChanged ?? [])]);
    },
    commit: (_worktree, message) => {
      calls.push(`commit ${message}`);
      return Promise.resolve(true);
    },
    push: (_worktree, branch) => {
      calls.push(`push ${branch}`);
      return Promise.resolve();
    },
    openPullRequest: (input) => {
      calls.push(`open ${input.branchName}`);
      return Promise.resolve('https://example.test/acme/widgets/pull/7');
    },
    remove: (worktree) => {
      calls.push('remove');
      fs.rmSync(worktree, { recursive: true, force: true });
      return Promise.resolve();
    },
  };
  return { vcs, calls, written: () => written };
}
