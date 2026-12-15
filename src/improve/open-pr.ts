import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/env';
import { parseDefinition } from '../definition/load';
import { runOrThrow, type CommandRunner } from '../lib/run-command';
import { gitAuthEnv, GitWorkspace, type VcsProvider } from '../vcs/git-workspace';
import { createPullRequestOpener } from '../vcs/pull-request';
import type { Proposal } from './propose';

const PROPOSAL_PREFIX = 'factory-improve/';

/** A code host that can open a pull request. */
export type CodeHost = Exclude<VcsProvider, 'none'>;

/** What opening the pull request needs from git and the code host; tests pass a fake. There is no merge call. */
export interface ProposalVcs {
  /** A branch from the base branch in a new worktree of the repository at `repoPath`. */
  create(worktree: string, branch: string): Promise<void>;
  changedFiles(worktree: string): Promise<string[]>;
  commit(worktree: string, message: string): Promise<boolean>;
  push(worktree: string, branch: string): Promise<void>;
  openPullRequest(input: { workspacePath: string; branchName: string; title: string; body: string }): Promise<string>;
  remove(worktree: string): Promise<void>;
}

/** `provider` is the code host from VCS_PROVIDER; the caller refuses `none`, which cannot open a pull request. */
export function gitProposalVcs(config: Config, provider: CodeHost, repoPath: string, runner: CommandRunner): ProposalVcs {
  const settings = { repoPath, baseBranch: config.BASE_BRANCH, provider, token: config.VCS_TOKEN, author: { name: config.COMMIT_AUTHOR_NAME, email: config.COMMIT_AUTHOR_EMAIL } };
  const workspace = new GitWorkspace(settings, runner);
  const opener = createPullRequestOpener({ provider, baseBranch: config.BASE_BRANCH, timeoutMs: 120_000, token: config.VCS_TOKEN, orgUrl: config.VCS_ORG_URL, project: config.VCS_PROJECT, repository: config.VCS_REPOSITORY }, runner);
  return {
    create: (worktree, branch) => workspace.create(worktree, branch),
    changedFiles: async (worktree) => {
      const status = await runOrThrow(runner, 'git', ['status', '--porcelain', '--untracked-files=all'], { cwd: worktree, timeoutMs: 120_000 });
      return status.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.slice(3));
    },
    commit: (worktree, message) => workspace.commitAll(worktree, message),
    push: async (worktree, branch) => {
      // The lease compares with the local copy of the remote branch; refresh it, so a branch deleted after an earlier proposal does not block the push.
      await runOrThrow(runner, 'git', ['fetch', '--prune', 'origin', `+refs/heads/${PROPOSAL_PREFIX}*:refs/remotes/origin/${PROPOSAL_PREFIX}*`], { cwd: repoPath, env: gitAuthEnv(settings, process.env), timeoutMs: 120_000 });
      await workspace.push(worktree, branch, branch);
    },
    openPullRequest: opener,
    remove: (worktree) => workspace.remove(worktree),
  };
}

/** Same changes, same branch name, so a second run for the same proposal reuses the branch instead of adding one. */
export function proposalBranch(proposal: Proposal): string {
  const hash = createHash('sha256').update(JSON.stringify(proposal.changes)).digest('hex').slice(0, 8);
  return `${PROPOSAL_PREFIX}${hash}`;
}

/**
 * Applies the changes to the definition as it is on the base branch, refuses anything that is not valid or that
 * touches another file, then commits, pushes and opens a pull request. Never merges. The worktree is always removed.
 */
export async function openProposalPr(input: { relativeFile: string; proposal: Proposal; title: string; body: string }, vcs: ProposalVcs): Promise<string> {
  const branch = proposalBranch(input.proposal);
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-proposal-'));
  fs.rmSync(worktree, { recursive: true, force: true });
  await vcs.create(worktree, branch);
  try {
    const file = path.join(worktree, input.relativeFile);
    const current = parseDefinition(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    if (!current.ok) throw new Error(`${input.relativeFile} on the base branch is not a valid definition: ${current.problems.join('; ')}`);
    const next = { ...current.definition };
    for (const change of input.proposal.changes) setField(next, change.field, change.to);
    const checked = parseDefinition(JSON.stringify(next));
    if (!checked.ok) throw new Error(`the proposed definition is not valid: ${checked.problems.join('; ')}`);
    fs.writeFileSync(file, `${JSON.stringify(checked.definition, null, 2)}\n`);
    const changed = await vcs.changedFiles(worktree);
    if (changed.some((name) => name !== input.relativeFile)) throw new Error(`refused: the change touches files other than ${input.relativeFile}: ${changed.join(', ')}`);
    if (!(await vcs.commit(worktree, input.title))) throw new Error(`${input.relativeFile} on the base branch already has these values; nothing to propose`);
    await vcs.push(worktree, branch);
    return await vcs.openPullRequest({ workspacePath: worktree, branchName: branch, title: input.title, body: input.body });
  } finally {
    await vcs.remove(worktree);
  }
}

/** Sets one dotted field, such as `agents.timeoutMs`, creating the section when the base file has none. */
function setField(target: Record<string, unknown>, field: string, value: number): void {
  const [section, key] = field.split('.');
  if (section === undefined || key === undefined) throw new Error(`unsupported field ${field}`);
  const current = target[section];
  target[section] = { ...(typeof current === 'object' && current !== null ? current : {}), [key]: value };
}
