import { z } from 'zod';
import type { CommandRunner } from '../lib/run-command';
import { runOrThrow } from '../lib/run-command';
import { cliEnv, type PullRequestSettings } from './pull-request';

export const CHECK_RESULTS = ['passed', 'failed', 'pending', 'skipped'] as const;
export type CheckResult = (typeof CHECK_RESULTS)[number];

export const REVIEW_STATES = ['approved', 'changes_requested', 'review_required', 'none'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export interface PullRequestStatus {
  /** `merged` and `closed` mean there is nothing left to watch. */
  state: 'open' | 'merged' | 'closed';
  review: ReviewState;
  checks: Array<{ name: string; result: CheckResult }>;
  /** Plain words for a person: what is wrong, or that nothing is. */
  summary: string;
}

const checkSchema = z.object({
  name: z.string().nullish(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  state: z.string().nullish(),
});

const viewSchema = z.object({
  state: z.string(),
  reviewDecision: z.string().nullish(),
  statusCheckRollup: z.array(checkSchema).default([]),
});

const FAILED = new Set(['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ERROR', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const SKIPPED = new Set(['SKIPPED', 'NEUTRAL']);

/** One check, from either shape GitHub sends: a check run (status + conclusion) or a commit status (state). */
export function resultOfCheck(check: z.infer<typeof checkSchema>): CheckResult {
  const conclusion = check.conclusion ?? '';
  const commitState = check.state ?? '';
  if (FAILED.has(conclusion) || FAILED.has(commitState)) return 'failed';
  if (SKIPPED.has(conclusion)) return 'skipped';
  if (conclusion === 'SUCCESS' || commitState === 'SUCCESS') return 'passed';
  return 'pending';
}

export function reviewStateOf(decision: string | null | undefined): ReviewState {
  if (decision === 'APPROVED') return 'approved';
  if (decision === 'CHANGES_REQUESTED') return 'changes_requested';
  if (decision === 'REVIEW_REQUIRED') return 'review_required';
  return 'none';
}

function summaryOf(state: PullRequestStatus['state'], review: ReviewState, checks: PullRequestStatus['checks']): string {
  if (state !== 'open') return `The pull request is ${state}.`;
  const failed = checks.filter((check) => check.result === 'failed');
  const pending = checks.filter((check) => check.result === 'pending');
  const parts: string[] = [];
  if (failed.length > 0) parts.push(`${failed.length} check(s) failed: ${failed.map((check) => check.name).join(', ')}`);
  if (pending.length > 0) parts.push(`${pending.length} check(s) still running`);
  if (review === 'changes_requested') parts.push('a reviewer asked for changes');
  if (review === 'review_required') parts.push('a review is still needed');
  return parts.length === 0 ? 'All checks passed and nothing is waiting.' : `${parts.join('; ')}.`;
}

/** Pure: turns the JSON `gh pr view` prints into the factory's own small shape. Anything unreadable throws a ZodError. */
export function statusFromView(json: unknown): PullRequestStatus {
  const view = viewSchema.parse(json);
  const upper = view.state.toUpperCase();
  const state = upper === 'MERGED' ? 'merged' : upper === 'CLOSED' ? 'closed' : 'open';
  const review = reviewStateOf(view.reviewDecision);
  const checks = view.statusCheckRollup.map((check) => ({ name: check.name ?? 'unnamed check', result: resultOfCheck(check) }));
  return { state, review, checks, summary: summaryOf(state, review, checks) };
}

export type PullRequestStatusReader = (pullRequest: string) => Promise<PullRequestStatus>;

/** A pull request reference is a number or a URL. Nothing else reaches the CLI, so it can not be read as an option. */
export const PULL_REQUEST_REF = /^(?:[0-9]{1,9}|https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/[0-9]{1,9})$/;

/** Reads a GitHub pull request with `gh pr view`. Azure Repos is not supported yet and says so. */
export function createPullRequestStatusReader(settings: PullRequestSettings, runner: CommandRunner, env: NodeJS.ProcessEnv = process.env): PullRequestStatusReader {
  return async (pullRequest) => {
    if (settings.provider !== 'github') throw new Error('reading pull request status is only supported for VCS_PROVIDER=github');
    if (!PULL_REQUEST_REF.test(pullRequest)) throw new Error('the pull request must be a number or a https://host/owner/repo/pull/N link');
    const result = await runOrThrow(runner, 'gh', ['pr', 'view', pullRequest, '--json', 'state,reviewDecision,statusCheckRollup'], { cwd: process.cwd(), timeoutMs: settings.timeoutMs, env: cliEnv(settings, env) });
    return statusFromView(JSON.parse(result.stdout));
  };
}
