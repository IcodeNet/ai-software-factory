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
