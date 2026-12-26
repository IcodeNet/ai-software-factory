import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/env';
import { parseDefinition } from '../definition/load';
import { runOrThrow, type CommandRunner } from '../lib/run-command';
import { gitAuthEnv, GitWorkspace, type VcsProvider } from '../vcs/git-workspace';
import { createOpenPullRequestFinder, createPullRequestOpener } from '../vcs/pull-request';
import type { Proposal } from './propose';

const PROPOSAL_PREFIX = 'factory-improve/';

/** A code host that can open a pull request. */
export type CodeHost = Exclude<VcsProvider, 'none'>;

/** What opening the pull request needs from git and the code host; tests pass a fake. There is no merge call and no force push. */
export interface ProposalVcs {
  /** The open pull request from `branch`, as a link or id, or undefined. */
  findOpenPullRequest(branch: string): Promise<string | undefined>;
  remoteBranchExists(branch: string): Promise<boolean>;
  /** A branch from the base branch in a new worktree of the repository at `repoPath`. */
  create(worktree: string, branch: string): Promise<void>;
  changedFiles(worktree: string): Promise<string[]>;
  commit(worktree: string, message: string): Promise<boolean>;
  /** A plain push: it fails rather than replace commits already on the remote branch. */
  push(worktree: string, branch: string): Promise<void>;
  openPullRequest(input: { workspacePath: string; branchName: string; title: string; body: string }): Promise<string>;
  remove(worktree: string): Promise<void>;
  deleteLocalBranch(branch: string): Promise<void>;
}

/** `provider` is the code host from VCS_PROVIDER; the caller refuses `none`, which cannot open a pull request. */
export function gitProposalVcs(config: Config, provider: CodeHost, repoPath: string, runner: CommandRunner): ProposalVcs {
  const settings = { repoPath, baseBranch: config.BASE_BRANCH, provider, token: config.VCS_TOKEN, author: { name: config.COMMIT_AUTHOR_NAME, email: config.COMMIT_AUTHOR_EMAIL } };
  const workspace = new GitWorkspace(settings, runner);
  const host = { provider, baseBranch: config.BASE_BRANCH, timeoutMs: 120_000, token: config.VCS_TOKEN, orgUrl: config.VCS_ORG_URL, project: config.VCS_PROJECT, repository: config.VCS_REPOSITORY };
  const opener = createPullRequestOpener(host, runner);
  const finder = createOpenPullRequestFinder(host, runner);
  const git = (args: string[], cwd: string) => runOrThrow(runner, 'git', args, { cwd, env: gitAuthEnv(settings, process.env), timeoutMs: 120_000 });
  return {
    findOpenPullRequest: (branch) => finder({ workspacePath: repoPath, branchName: branch }),
    remoteBranchExists: async (branch) => (await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], repoPath)).stdout.trim() !== '',
    create: (worktree, branch) => workspace.create(worktree, branch),
    changedFiles: async (worktree) => {
      const status = await git(['status', '--porcelain', '--untracked-files=all'], worktree);
      return status.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.slice(3));
    },
    commit: (worktree, message) => workspace.commitAll(worktree, message),
    push: async (worktree, branch) => {
      await git(['push', 'origin', `${branch}:refs/heads/${branch}`], worktree);
    },
    openPullRequest: opener,
    remove: (worktree) => workspace.remove(worktree),
    deleteLocalBranch: async (branch) => {
      await git(['branch', '-D', branch], repoPath);
    },
  };
}

/** Same changes, same branch name, so a second run for the same proposal finds the first one instead of adding one. */
export function proposalBranch(proposal: Proposal): string {
  const hash = createHash('sha256').update(JSON.stringify(proposal.changes)).digest('hex').slice(0, 8);
  return `${PROPOSAL_PREFIX}${hash}`;
}

/** The proposal's branch is on the remote with no open pull request; the command gives the delete command as the Fix. */
export class LeftoverBranchError extends Error {
  constructor(readonly branch: string) {
    super(`branch ${branch} is already on the remote with no open pull request (a closed proposal?), and the factory never overwrites it`);
    this.name = 'LeftoverBranchError';
  }
}

export type ProposalPrResult = { status: 'opened'; pullRequest: string } | { status: 'already_proposed'; pullRequest: string };

/**
 * Applies the changes to the definition as it is on the base branch, refuses anything that is not valid or that
 * touches another file, then commits, pushes and opens a pull request. Never merges and never force-pushes: an open
 * pull request for the same change is reported as already proposed, and a leftover remote branch is refused, because
 * a reviewer may have pushed to it. The worktree and the local branch are always removed.
 */
export async function openProposalPr(input: { relativeFile: string; proposal: Proposal; title: string; body: string }, vcs: ProposalVcs): Promise<ProposalPrResult> {
  const branch = proposalBranch(input.proposal);
  const existing = await vcs.findOpenPullRequest(branch);
  if (existing !== undefined) return { status: 'already_proposed', pullRequest: existing };
  if (await vcs.remoteBranchExists(branch)) throw new LeftoverBranchError(branch);
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-proposal-'));
  fs.rmSync(worktree, { recursive: true, force: true });
  try {
    await vcs.create(worktree, branch);
    const file = path.join(worktree, input.relativeFile);
    const current = parseDefinition(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
    if (!current.ok) throw new Error(`${input.relativeFile} on the base branch is not a valid definition: ${current.problems.join('; ')}`);
    const next = { ...current.definition };
    for (const change of input.proposal.changes) {
      // The value is written as a number, not a step, so a base copy that moved since the report was read must not be overwritten.
      const base = getField(next, change.field);
      if (base !== undefined && base !== change.from) throw new Error(`${input.relativeFile} on the base branch has ${change.field} ${String(base)}, not the ${change.from} this proposal started from; run the report again`);
      setField(next, change.field, change.to);
    }
    const checked = parseDefinition(JSON.stringify(next));
    if (!checked.ok) throw new Error(`the proposed definition is not valid: ${checked.problems.join('; ')}`);
    fs.writeFileSync(file, `${JSON.stringify(checked.definition, null, 2)}\n`);
    const changed = await vcs.changedFiles(worktree);
    if (changed.some((name) => name !== input.relativeFile)) throw new Error(`refused: the change touches files other than ${input.relativeFile}: ${changed.join(', ')}`);
    if (!(await vcs.commit(worktree, input.title))) throw new Error(`${input.relativeFile} on the base branch already has these values; nothing to propose`);
    await vcs.push(worktree, branch);
    return { status: 'opened', pullRequest: await vcs.openPullRequest({ workspacePath: worktree, branchName: branch, title: input.title, body: input.body }) };
  } finally {
    await vcs.remove(worktree);
    // The branch is on the remote now (or was never pushed); a local copy would only pile up.
    await vcs.deleteLocalBranch(branch).catch(() => undefined);
  }
}

/** One dotted field's value, such as `agents.timeoutMs`, or undefined when the section or the key is not there. */
function getField(target: Record<string, unknown>, field: string): unknown {
  const [section, key] = field.split('.');
  const current = section === undefined ? undefined : target[section];
  return typeof current === 'object' && current !== null && key !== undefined ? (current as Record<string, unknown>)[key] : undefined;
}

/** Sets one dotted field, such as `agents.timeoutMs`, creating the section when the base file has none. */
function setField(target: Record<string, unknown>, field: string, value: number): void {
  const [section, key] = field.split('.');
  if (section === undefined || key === undefined) throw new Error(`unsupported field ${field}`);
  const current = target[section];
  target[section] = { ...(typeof current === 'object' && current !== null ? current : {}), [key]: value };
}
