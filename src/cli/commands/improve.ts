import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, FACTORY_CHECKOUT_PATH, loadConfig, type Config } from '../../config/env';
import { loadDefinition } from '../../definition/load';
import { EvidenceFileError, readEvidence, type Evidence } from '../../improve/evidence';
import { gitProposalVcs, LeftoverBranchError, openProposalPr, type CodeHost, type ProposalVcs } from '../../improve/open-pr';
import { buildProposal, MIN_REPEATS, type Proposal } from '../../improve/propose';
import { runCommand, runOrThrow, type CommandRunner } from '../../lib/run-command';
import { contextEnv, effectiveEnv, readEnvFile } from '../env-file';
import { setFix, shellQuote } from '../fixes';
import { CLI, UsageError, type CliContext, type CommandResult, type Problem } from '../types';
import { DEFAULT_DEFINITION_FILE } from './definition';

export const DEFAULT_IMPROVE_DAYS = 30;
const MAX_IMPROVE_DAYS = 365;
const DAY_MS = 86_400_000;

export interface ImproveData {
  window: { from: string; to: string; days: number };
  /** True unless a pull request was asked for with --open-pr. */
  dryRun: boolean;
  database: string;
  definitionFile?: string;
  runsRead: number;
  notes: string[];
  proposal: Proposal;
  pullRequest?: string;
  /** True when an open pull request already held this proposal, so nothing was pushed. */
  alreadyProposed?: boolean;
}

export interface ImproveDeps {
  now: () => Date;
  runner: CommandRunner;
  vcsFor: (config: Config, provider: CodeHost, repoPath: string) => ProposalVcs;
}

const DEFAULT_DEPS: ImproveDeps = { now: () => new Date(), runner: runCommand, vcsFor: (config, provider, repoPath) => gitProposalVcs(config, provider, repoPath, runCommand) };

function parseDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_IMPROVE_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_IMPROVE_DAYS) throw new UsageError(`--days must be a whole number from 1 to ${MAX_IMPROVE_DAYS}, not "${value}"`, `${CLI} improve propose --days ${DEFAULT_IMPROVE_DAYS}`);
  return days;
}

/** FACTORY_DEFINITION when set (relative to the folder the command was typed in), else ./factory.json when it exists. */
function definitionPath(context: CliContext, env: Record<string, string | undefined>): string | undefined {
  const named = env.FACTORY_DEFINITION?.trim();
  if (named !== undefined && named !== '') return path.resolve(context.cwd, named);
  const local = path.join(context.cwd, DEFAULT_DEFINITION_FILE);
  return fs.existsSync(local) ? local : undefined;
}

/**
 * Reads failed and held runs and lesson outcomes, groups repeated causes and proposes changes to factory.json. A dry
 * run by default; with --open-pr it opens one pull request that changes only the definition file, and never merges.
 */
export async function improveProposeCommand(context: CliContext, options: { days?: string | undefined; openPr: boolean; database?: string }, deps: ImproveDeps = DEFAULT_DEPS): Promise<CommandResult<ImproveData>> {
  const days = parseDays(options.days);
  const env = contextEnv(context);
  const to = deps.now();
  const from = new Date(to.getTime() - days * DAY_MS);
  // The gateway's timer passes the file it has open; typed, a relative path resolves from the package folder, where `npm start` runs the gateway.
  const database = options.database ?? path.resolve(FACTORY_CHECKOUT_PATH, env.SQLITE_DB_PATH ?? './data/factory-memory.db');
  let evidence: Evidence = { jobs: [], lessons: [], notes: [] };
  let fileProblem: Problem | undefined;
  try {
    evidence = readEvidence(database, from.toISOString(), to.toISOString());
  } catch (error) {
    if (!(error instanceof EvidenceFileError)) throw error;
    fileProblem = { message: `${error.message}, so no runs were read`, fix: `${CLI} config set SQLITE_DB_PATH=./data/factory-memory.db   # or the path of your gateway's database file` };
  }
  const definitionFile = definitionPath(context, env);
  const loaded = definitionFile === undefined ? undefined : loadDefinition(definitionFile);
  const definition = loaded?.ok === true ? loaded.definition : undefined;
  // The shell and the settings file without the definition: a value set there wins, so factory.json is not the place to change it.
  const local = effectiveEnv(readEnvFile(context.envFile), context.env);
  const proposal = buildProposal(evidence.jobs, evidence.lessons, definition, { AGENT_TIMEOUT_MS: local.AGENT_TIMEOUT_MS });
  const data: ImproveData = { window: { from: from.toISOString(), to: to.toISOString(), days }, dryRun: !options.openPr, database, ...(definitionFile === undefined ? {} : { definitionFile }), runsRead: evidence.jobs.length, notes: evidence.notes, proposal };
  const validateFix = `${CLI} definition validate --file ${shellQuote(definitionFile ?? DEFAULT_DEFINITION_FILE)}`;
  const problems: Problem[] = [
    ...(fileProblem === undefined ? [] : [fileProblem]),
    ...(loaded?.ok === false ? [{ message: `${definitionFile ?? ''} is not a valid factory definition: ${loaded.problems.join('; ')}`, fix: validateFix }] : []),
    ...proposal.problems.map((message) => ({ message: `the proposed definition would not be valid: ${message}`, fix: validateFix })),
  ];
  if (problems.length > 0 || !options.openPr) return { command: 'improve propose', exitCode: problems.length > 0 ? 1 : 0, data, problems };
  return openPr(context, data, deps);
}

async function openPr(context: CliContext, data: ImproveData, deps: ImproveDeps): Promise<CommandResult<ImproveData>> {
  const failed = (problem: Problem): CommandResult<ImproveData> => ({ command: 'improve propose', exitCode: 1, data, problems: [problem] });
  const file = data.definitionFile;
  if (file === undefined) return failed({ message: '--open-pr needs a factory.json in a git repository; none was found', fix: `${CLI} config set FACTORY_DEFINITION=/path/to/repo/factory.json` });
  if (data.proposal.changes.length === 0) return { command: 'improve propose', exitCode: 0, data, problems: [], notes: [{ message: 'no change to propose, so no pull request was opened', fix: 'nothing to do' }] };
  let config: Config;
  try {
    config = loadConfig(contextEnv(context));
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return failed({ message: error.issues.join('; '), fix: `${CLI} config check` });
  }
  const provider = config.VCS_PROVIDER;
  if (provider === 'none') return failed({ message: '--open-pr needs a code host to open the pull request on; VCS_PROVIDER is none', fix: `${CLI} config set VCS_PROVIDER=github` });
  let repoPath: string;
  try {
    repoPath = (await runOrThrow(deps.runner, 'git', ['rev-parse', '--show-toplevel'], { cwd: path.dirname(file), timeoutMs: 30_000 })).stdout.trim();
  } catch {
    return failed({ message: `${file} is not inside a git repository, so there is nothing to open a pull request on`, fix: `git -C ${shellQuote(path.dirname(file))} status   # the definition must be checked in to a repository with an origin remote` });
  }
  const relativeFile = path.relative(fs.realpathSync(repoPath), fs.realpathSync(file));
  // A link can lead out of the repository the path names (git follows it to another one); the pull request must only touch a file inside the named repository.
  const named = repositoryAbove(path.resolve(path.dirname(file)));
  if (named !== undefined && fs.realpathSync(named) !== fs.realpathSync(repoPath)) {
    return failed({ message: `${file} is reached through a link from the repository at ${named} into the one at ${repoPath}, so no pull request was opened`, fix: `${setFix('FACTORY_DEFINITION', path.join(named, DEFAULT_DEFINITION_FILE))}   # a definition file inside the repository, not a link to another one` });
  }
  if (relativeFile === '' || relativeFile.startsWith('..') || path.isAbsolute(relativeFile)) {
    return failed({ message: `${file} resolves to ${fs.realpathSync(file)}, which is outside the repository at ${repoPath}, so no pull request was opened`, fix: `${setFix('FACTORY_DEFINITION', path.join(repoPath, DEFAULT_DEFINITION_FILE))}   # a definition file inside the repository, not a link to another one` });
  }
  try {
    const opened = await openProposalPr({ relativeFile, proposal: data.proposal, title: prTitle(data.proposal), body: prBody(data, relativeFile) }, deps.vcsFor(config, provider, repoPath));
    return { command: 'improve propose', exitCode: 0, data: { ...data, pullRequest: opened.pullRequest, alreadyProposed: opened.status === 'already_proposed' }, problems: [] };
  } catch (error) {
    if (error instanceof LeftoverBranchError) return failed({ message: `${error.message}. Delete it to propose the change again; first check it holds nothing you want to keep`, fix: `git -C ${shellQuote(repoPath)} push origin --delete ${error.branch}` });
    return failed({ message: `could not open the pull request: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error'}`, fix: `${CLI} improve propose   # read the dry-run report, fix the cause, then add --open-pr again` });
  }
}

/** The nearest folder at or above `dir` holding `.git`, walking the path as written; a folder that is itself a link is skipped, since its `.git` belongs to where the link leads. */
function repositoryAbove(dir: string): string | undefined {
  for (let current = dir; ; current = path.dirname(current)) {
    if (!fs.lstatSync(current).isSymbolicLink() && fs.existsSync(path.join(current, '.git'))) return current;
    if (path.dirname(current) === current) return undefined;
  }
}

/** Azure Repos gives a bare id and GitHub a link; either reads as "pull request …". */
function pullRequestName(ref: string): string {
  return `pull request ${ref}`;
}

function prTitle(proposal: Proposal): string {
  return `Factory improvement: ${proposal.changes.map((change) => `${change.label} ${change.plain}`).join(', ')}`;
}

/** Only factory-made values (fault codes and their fixed meaning, job ids, branch-safe ticket ids): run reasons can quote a ticket, so they are never copied here (ADR 0135). */
export function prBody(data: ImproveData, relativeFile: string): string {
  const changes = data.proposal.changes.map((change) => `- ${change.label} (\`${change.field}\`): ${change.from} to ${change.to}, that is ${change.plain}, because of ${change.cause} (explained under Evidence). ${change.why}.`);
  const evidence = data.proposal.repeated
    .filter((group) => data.proposal.changes.some((change) => change.cause === group.code))
    .flatMap((group) => [`### ${group.code} on ${group.tickets} tickets`, '', `What it means: ${group.meaning}`, '', ...group.runs.map((run) => `- job \`${run.jobId}\`, ticket \`${run.ticket}\`, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, work kept on \`${run.branch}\``}`), '']);
  return [
    `The factory read its failed and held runs from ${data.window.from} to ${data.window.to} and found causes that repeated on ${MIN_REPEATS} or more tickets. This pull request changes only \`${relativeFile}\`, the factory definition. Nothing merges by itself: a person reviews it.`,
    '',
    '## Changes',
    '',
    ...changes,
    '',
    '## Evidence: the runs that motivated it',
    '',
    'A job id is the job ledger row (see the Dashboard or `GET /jobs`); a ticket id is shown in its branch-safe form.',
    '',
    ...evidence,
    `Opened by \`${CLI} improve propose --open-pr\`. See ADR 0135 in the factory's docs/decisions.`,
  ].join('\n');
}

export function formatImprove(data: ImproveData): string {
  const { proposal } = data;
  const lines = [`Improvement proposal for the last ${data.window.days} days (${data.dryRun ? 'dry run: nothing was changed' : 'pull request asked for'})`, `Failed or held runs read: ${data.runsRead}, from ${data.database}`, ...data.notes.map((note) => `  note: ${note}`), ''];
  if (proposal.repeated.length === 0) lines.push(`No cause repeated on ${MIN_REPEATS} or more tickets.`);
  else lines.push(`Causes that repeated on ${MIN_REPEATS} or more tickets:`);
  for (const group of proposal.repeated) {
    const change = proposal.changes.find((item) => item.cause === group.code);
    const outside = proposal.localAdvice.find((item) => item.cause === group.code);
    lines.push(`  ${group.code} on ${group.tickets} tickets. What it means: ${group.meaning}`);
    lines.push(...group.runs.map((run) => `    evidence: job ${run.jobId}, ticket ${run.ticket}, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, kept on ${run.branch}`}`));
    lines.push(change === undefined ? `    proposed change: none; ${outside === undefined ? 'this cause needs a person to decide (see "What it means")' : `the setting is outside factory.json. ${outside.advice}`}` : `    proposed change: ${change.label} (${change.field}) from ${change.from} to ${change.to}, that is ${change.plain}. ${change.why}`);
  }
  if (proposal.rare.length > 0) lines.push(`Seen on fewer than ${MIN_REPEATS} tickets (not acted on): ${proposal.rare.map((item) => `${item.code} (${item.tickets})`).join(', ')}`);
  if (proposal.lessons.length > 0) {
    lines.push('Lessons whose runs were held more often than helped (lessons are not in factory.json; read or reset them in the lesson store):');
    lines.push(...proposal.lessons.map((lesson) => `  lesson ${lesson.id} (${lesson.category}): ${lesson.status}, helped ${lesson.helped}, missed ${lesson.missed}`));
  }
  if (data.pullRequest !== undefined) lines.push(data.alreadyProposed === true ? `Already proposed: this change is waiting for review in ${pullRequestName(data.pullRequest)}. Nothing was pushed.` : `Opened ${pullRequestName(data.pullRequest)}`);
  else if (proposal.changes.length > 0 && data.dryRun) lines.push(data.definitionFile === undefined ? 'No factory.json was found, so the change cannot be written; set FACTORY_DEFINITION to the definition file.' : `To open this as a pull request against ${data.definitionFile}: ${CLI} improve propose --open-pr`);
  return lines.join('\n');
}
