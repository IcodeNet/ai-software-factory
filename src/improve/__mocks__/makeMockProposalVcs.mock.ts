import fs from 'node:fs';
import path from 'node:path';
import type { ProposalVcs } from '../open-pr';

/** A fake code host: `create` copies `baseDir` (when given) into the worktree, then puts `baseFile` there as the base branch's copy; every call is recorded. */
export function makeMockProposalVcs(options: { relativeFile: string; baseFile: string; baseDir?: string; extraChanged?: string[]; openPullRequest?: string; remoteBranch?: boolean; createFails?: boolean }): { vcs: ProposalVcs; calls: string[]; bodies: string[]; written: () => string | undefined } {
  const calls: string[] = [];
  const bodies: string[] = [];
  let written: string | undefined;
  const vcs: ProposalVcs = {
    findOpenPullRequest: (branch) => {
      calls.push(`find ${branch}`);
      return Promise.resolve(options.openPullRequest);
    },
    remoteBranchExists: () => Promise.resolve(options.remoteBranch ?? false),
    create: (worktree, branch) => {
      calls.push(`create ${branch}`);
      fs.mkdirSync(worktree, { recursive: true });
      if (options.createFails === true) return Promise.reject(new Error('worktree add failed'));
      if (options.baseDir !== undefined) fs.cpSync(options.baseDir, worktree, { recursive: true });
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
      bodies.push(input.body);
      return Promise.resolve('https://example.test/acme/widgets/pull/7');
    },
    remove: (worktree) => {
      calls.push('remove');
      fs.rmSync(worktree, { recursive: true, force: true });
      return Promise.resolve();
    },
    deleteLocalBranch: (branch) => {
      calls.push(`delete ${branch}`);
      return Promise.resolve();
    },
  };
  return { vcs, calls, bodies, written: () => written };
}
