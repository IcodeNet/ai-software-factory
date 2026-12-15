import path from 'node:path';
import { ConfigError, loadConfig } from '../../config/env';
import { runCommand, type CommandRunner } from '../../lib/run-command';
import { createPullRequestStatusReader, PULL_REQUEST_REF, type PullRequestStatus, type PullRequestStatusReader } from '../../vcs/pull-request-status';
import { branchNames, type TicketOutcome } from '../../workflows/ticket-to-pr';
import { contextEnv } from '../env-file';
import { UsageError, type CliContext, type CommandResult, type Problem } from '../types';
import { createScriptResumeRunner, readTicket, type ResumeRunner } from './resume';

export interface PrStatusData {
  pullRequest: string;
  status?: PullRequestStatus;
}

export interface PrFixData {
  pullRequest: string;
  status?: PullRequestStatus;
  outcome?: TicketOutcome;
  /** True when the pull request needed nothing, so no agent ran. */
  nothingToFix?: boolean;
}

function requirePullRequest(value: string | undefined, usage: string): string {
  if (value === undefined) throw new UsageError('this command needs --pr NUMBER_OR_LINK', `npm run factory -- ${usage}`);
  if (!PULL_REQUEST_REF.test(value)) throw new UsageError(`--pr "${value}" is not a pull request number or a https://host/owner/repo/pull/N link`, `npm run factory -- ${usage}`);
  return value;
}

function readerFor(context: CliContext, runner: CommandRunner): PullRequestStatusReader | Problem {
  const env = contextEnv(context);
  try {
    const config = loadConfig(env);
    if (config.VCS_PROVIDER !== 'github') return { message: `reading pull request status needs VCS_PROVIDER=github, not ${config.VCS_PROVIDER}`, fix: 'npm run factory -- config set VCS_PROVIDER=github' };
    return createPullRequestStatusReader({ provider: 'github', baseBranch: config.BASE_BRANCH, timeoutMs: 120_000, token: config.VCS_TOKEN }, runner, env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { message: error.issues.join('; '), fix: 'npm run factory -- config check' };
  }
}

/** Reads one pull request's checks and reviews. Changes nothing. */
export async function prStatusCommand(context: CliContext, options: { pr?: string }, runner: CommandRunner = runCommand): Promise<CommandResult<PrStatusData>> {
  const pullRequest = requirePullRequest(options.pr, 'pr status --pr 42');
  const reader = readerFor(context, runner);
  if (typeof reader !== 'function') return { command: 'pr status', exitCode: 1, data: { pullRequest }, problems: [reader] };
  try {
    return { command: 'pr status', exitCode: 0, data: { pullRequest, status: await reader(pullRequest) }, problems: [] };
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : 'unknown error';
    return { command: 'pr status', exitCode: 1, data: { pullRequest }, problems: [{ message: `could not read the pull request: ${reason}`, fix: 'gh auth status   # gh must be signed in, and VCS_TOKEN or the gh login must reach the repository' }] };
  }
}

/**
 * Reads the pull request and, only when a check failed or a reviewer asked for changes, runs one repair on the
 * ticket's branch and pushes it so the same pull request updates. The usual verify, review and delivery checks run
 * first, with a fresh attempt count. A pull request with nothing wrong, or one already merged or closed, runs no agent.
 */
export async function prFixCommand(context: CliContext, options: { pr?: string; ticket?: string }, runner: CommandRunner = runCommand, resume: ResumeRunner = createScriptResumeRunner()): Promise<CommandResult<PrFixData>> {
  const pullRequest = requirePullRequest(options.pr, 'pr fix --ticket ./ticket.json --pr 42');
  if (options.ticket === undefined) throw new UsageError('pr fix needs --ticket FILE', 'npm run factory -- pr fix --ticket ./ticket.json --pr 42');
  const item = readTicket(context, options.ticket);
  const reader = readerFor(context, runner);
  if (typeof reader !== 'function') return { command: 'pr fix', exitCode: 1, data: { pullRequest }, problems: [reader] };
  let status: PullRequestStatus;
  try {
    status = await reader(pullRequest);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split('\n')[0] : 'unknown error';
    return { command: 'pr fix', exitCode: 1, data: { pullRequest }, problems: [{ message: `could not read the pull request: ${reason}`, fix: 'gh auth status' }] };
  }
  const needsWork = status.state === 'open' && (status.checks.some((check) => check.result === 'failed') || status.review === 'changes_requested');
  if (!needsWork) return { command: 'pr fix', exitCode: 0, data: { pullRequest, status, nothingToFix: true }, problems: [] };
  // RESUME_JOB_KEY is cleared so a value exported in the shell cannot make a repair write a job-ledger row.
  const env = { ...contextEnv(context), RESUME_FEEDBACK: status.summary, RESUME_PULL_REQUEST: pullRequest, RESUME_JOB_KEY: undefined };
  let outcome: TicketOutcome;
  try {
    outcome = await resume(path.resolve(context.cwd, options.ticket), branchNames(item.id).work, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return { command: 'pr fix', exitCode: 1, data: { pullRequest, status }, problems: [{ message: `the repair could not start: ${reason}`, fix: `git ls-remote --heads origin ${branchNames(item.id).work}   # the pull request's branch must be on the remote` }] };
  }
  const done = outcome.status === 'pr_created';
  const problems: Problem[] = done ? [] : [{ message: `the repair ended as ${outcome.status}${'reason' in outcome ? `: ${outcome.reason}` : ''}`, fix: 'npm run factory -- doctor' }];
  return { command: 'pr fix', exitCode: done ? 0 : 1, data: { pullRequest, status, outcome }, problems };
}
