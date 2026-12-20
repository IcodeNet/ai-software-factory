/**
 * Version-control port. It names what src/vcs/git-workspace.ts and src/vcs/pull-request.ts do today,
 * so new adapters and a later pipeline refactor can target one interface.
 */
export interface BranchRequest {
  workspacePath: string;
  branchName: string;
}

export interface CommitRequest {
  workspacePath: string;
  message: string;
}

/** `remoteBranch` differs from `localBranch` when a failed run is pushed to a quarantine branch. */
export interface PushRequest {
  workspacePath: string;
  localBranch: string;
  remoteBranch: string;
}

export interface PullRequestRequest {
  workspacePath: string;
  branchName: string;
  title: string;
  body: string;
}

/** `id` is what the provider CLI prints today: a URL for GitHub, a numeric id for Azure Repos. */
export interface PullRequestRef {
  id: string;
}

export interface VcsPort {
  readonly id: string;
  /** Creates a worktree on a branch from the base branch, resetting a branch left by an earlier run. */
  branch(request: BranchRequest): Promise<void>;
  /** Staged diff of the worktree against the base branch. */
  diffAgainstBase(workspacePath: string): Promise<string>;
  /** Returns false when there was nothing to commit. */
  commit(request: CommitRequest): Promise<boolean>;
  push(request: PushRequest): Promise<void>;
  openPullRequest(request: PullRequestRequest): Promise<PullRequestRef>;
  /** Not built today: src/vcs has no pull-request comment call yet. */
  comment(pullRequest: PullRequestRef, body: string): Promise<void>;
  removeWorkspace(workspacePath: string): Promise<void>;
}

/** A branch on the code host: its full name (for example `aeep/<key>`) and the commit it points at. */
export interface RemoteBranch {
  name: string;
  headSha: string;
}

/**
 * Who moved a branch, read from the code host's own record of pushes (not from the commit author, which anyone can write).
 * `complete` is false when the record may be cut short, so the answer cannot be trusted either way.
 */
export interface BranchPushRecord {
  complete: boolean;
  /** The account behind each recorded push or creation of the branch (numeric id and account type, never a login). */
  actors: ReadonlyArray<{ id: number; type: string }>;
  /** The commit the most recent recorded push left the branch at. */
  latestSha: string;
}

export type BranchDeleteOutcome = 'deleted' | 'skipped-changed';

/**
 * Remote branch operations for one repository, kept apart from `VcsPort` because they need no workspace. A provider
 * adapter implements them over the code host's git-ref calls. `deleteBranch` is a compare-and-set as far as the host
 * allows: it refuses (`skipped-changed`, nothing deleted) when the branch has moved from `expectedHeadSha`, is gone, is
 * protected, is the default branch, is in a repository other than the configured one, or has an open pull request as head or as base.
 * Any other failure throws.
 */
export interface RemoteBranchPort {
  /** Branches whose name starts with `prefix`. Throws when the list may be incomplete. */
  listBranches(prefix: string): Promise<readonly RemoteBranch[]>;
  readBranchPushes(name: string): Promise<BranchPushRecord>;
  deleteBranch(request: { name: string; expectedHeadSha: string }): Promise<BranchDeleteOutcome>;
}
