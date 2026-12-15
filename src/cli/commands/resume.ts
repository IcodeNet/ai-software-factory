import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError, loadConfig } from '../../config/env';
import { runCommand, type CommandRunner } from '../../lib/run-command';
import { findPackageRoot } from './demo';
import { branchNames, type TicketOutcome } from '../../workflows/ticket-to-pr';
import type { WorkItem } from '../../ports/work-item';
import { JOB_KEY_PATTERN } from '../../ledger/resumed-run';
import { contextEnv } from '../env-file';
import { UsageError, type CliContext, type CommandResult, type Problem } from '../types';

export interface ResumeData {
  ticketId: string;
  fromBranch: string;
  /** The job ledger key the outcome is recorded under when the ledger is on: `--job`, or the ticket id. */
  jobKey?: string;
  outcome?: TicketOutcome;
}

const ticketSchema = z.object({ id: z.string().min(1).max(100), title: z.string().min(1).max(500), description: z.string().max(20_000), acceptanceCriteria: z.string().max(20_000) }).strict();

/** Letters, digits and `._/-`, no `..` and no leading dash, so the name cannot be read as a git option or climb out of refs/heads. */
const BRANCH_PATTERN = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/;

/** The ticket id cannot be a job key, so the run is not recorded; the inbox item has the key to pass instead. */
const UNRECORDED_NOTE: Problem = {
  message: 'this resume will not be recorded in the job ledger, because the ticket id has characters a job key cannot hold (only letters, digits and ._:/- are allowed). Its "Waiting on you" item stays listed.',
  fix: 'npm run factory -- resume --ticket <ticket file> --job <job key>   # the job key is the "ticket" shown on the "Waiting on you" item',
};

export type ResumeRunner = (ticketFile: string, fromBranch: string, env: NodeJS.ProcessEnv) => Promise<TicketOutcome>;

const outcomeSchema = z.object({ status: z.enum(['ignored', 'pr_created', 'branch_pushed', 'quarantined', 'blocked']), ticketId: z.string() }).passthrough();

/** Runs the script that owns the gateway wiring, so this module never imports the gateway or its `.env` loader. */
export function createScriptResumeRunner(runner: CommandRunner = runCommand, root = findPackageRoot(__dirname)): ResumeRunner {
  return async (ticketFile, fromBranch, env) => {
    const tsx = path.join(root, 'node_modules', '.bin', 'tsx');
    const result = await runner(tsx, ['scripts/resume-ticket.ts'], { cwd: root, env: { ...env, RESUME_TICKET_FILE: ticketFile, RESUME_FROM_BRANCH: fromBranch }, timeoutMs: 3_600_000 });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim().split('\n').at(-1) || `the resume script exited with ${result.exitCode}`);
    const line = result.stdout.trim().split('\n').at(-1) ?? '';
    return outcomeSchema.parse(JSON.parse(line)) as TicketOutcome;
  };
}

/** The remote-branch check only helps when the branch is the problem; a missing folder needs the setting changed. */
function fixForStartFailure(reason: string, fromBranch: string): string {
  if (reason.includes('does not exist, so')) return 'npm run factory -- config set REPO_PATH=/full/path/to/your/clone   # the folder must already hold a clone of the repository; to have the factory clone it instead, set REPO_URL to the repository address';
  return `git ls-remote --heads origin ${fromBranch}   # the branch must be on the remote`;
}

export function readTicket(context: CliContext, file: string): WorkItem {
  const target = path.resolve(context.cwd, file);
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch {
    throw new UsageError(`cannot read the ticket file ${target}`, 'npm run factory -- resume --ticket ./ticket.json');
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new UsageError(`${target} is not valid JSON`, 'the file holds one object: {"id","title","description","acceptanceCriteria"}');
  }
  const parsed = ticketSchema.safeParse(json);
  if (!parsed.success) throw new UsageError(`ticket file problem: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ')}`, 'the file holds one object: {"id","title","description","acceptanceCriteria"}');
  return parsed.data;
}

/**
 * Continues a ticket that was quarantined or blocked. The work stays on its quarantine branch, so a person can fix it
 * there first. The resumed run makes no triage call and no first agent run; prepare, verify, review, change risk and
 * the pull request all run again, with a fresh attempt count, so the cap of three still holds. With the job ledger on,
 * the script records the outcome under the job key (`--job`, default the ticket id), which clears or replaces the
 * hold in the "waiting on you" inbox (ADR 0132). A run that could not start records nothing, so the hold stays.
 */
export async function resumeCommand(context: CliContext, options: { ticket?: string; from?: string; job?: string }, run: ResumeRunner = createScriptResumeRunner()): Promise<CommandResult<ResumeData>> {
  if (options.ticket === undefined) throw new UsageError('resume needs --ticket FILE', 'npm run factory -- resume --ticket ./ticket.json');
  const item = readTicket(context, options.ticket);
  const fromBranch = options.from ?? branchNames(item.id).quarantine;
  if (!BRANCH_PATTERN.test(fromBranch)) throw new UsageError(`--from "${fromBranch}" is not a safe branch name`, `npm run factory -- resume --ticket ${options.ticket} --from quarantine/${item.id.toLowerCase()}`);
  if (options.job !== undefined && !JOB_KEY_PATTERN.test(options.job)) throw new UsageError(`--job "${options.job}" is not a job key`, 'copy the job key from the "waiting on you" inbox item (its ticket field), or leave --job out to use the ticket id');
  const jobKey = options.job ?? (JOB_KEY_PATTERN.test(item.id) ? item.id : undefined);
  const notes: Problem[] = jobKey === undefined ? [UNRECORDED_NOTE] : [];
  // Set even when undefined, so a RESUME_JOB_KEY exported in the shell cannot record the run under another key.
  const env = { ...contextEnv(context), RESUME_JOB_KEY: jobKey };
  try {
    loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const problems = error.issues.map((issue): Problem => ({ message: issue, fix: 'npm run factory -- config check' }));
    return { command: 'resume', exitCode: 1, data: { ticketId: item.id, fromBranch, ...(jobKey === undefined ? {} : { jobKey }) }, problems, notes };
  }
  let outcome: TicketOutcome;
  try {
    outcome = await run(path.resolve(context.cwd, options.ticket), fromBranch, env);
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'unknown error';
    return { command: 'resume', exitCode: 1, data: { ticketId: item.id, fromBranch, ...(jobKey === undefined ? {} : { jobKey }) }, problems: [{ message: `resume could not start: ${reason}`, fix: fixForStartFailure(reason, fromBranch) }], notes };
  }
  const done = outcome.status === 'pr_created' || outcome.status === 'branch_pushed';
  const fault = 'fault' in outcome ? outcome.fault : undefined;
  const problems: Problem[] = done ? [] : [{ message: `resumed ticket ended as ${outcome.status}${'reason' in outcome ? `: ${outcome.reason}` : ''}${fault === undefined ? '' : ` [${fault.code}]`}`, fix: fault === undefined ? 'fix the branch or the settings, then run the same command again' : fault.action }];
  return { command: 'resume', exitCode: done ? 0 : 1, data: { ticketId: item.id, fromBranch, ...(jobKey === undefined ? {} : { jobKey }), outcome }, problems, notes };
}
