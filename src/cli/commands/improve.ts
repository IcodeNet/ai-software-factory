import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ConfigError, FACTORY_CHECKOUT_PATH, IMPROVE_PROPOSE_TARGET_IDS, loadConfig, withDefaultScanner, type Config } from '../../config/env';
import { loadDefinition } from '../../definition/load';
import { planStageStartupProblems } from '../../definition/plan-section';
import type { FactoryDefinition } from '../../definition/schema';
import { definitionToSettings } from '../../definition/to-settings';
import { buildModels } from '../../adapters/registry';
import { CLASSIFY_TOTAL_MS, classifyUnclassified, labelsForProposal, type LabelCache, type ModelClassification } from '../../improve/classify';
import { EvidenceFileError, MAX_JOBS, readEvidence, type Evidence, type FailedJob } from '../../improve/evidence';
import { gitProposalVcs, LeftoverBranchError, openProposalPr, ProposalStoppedError, type CodeHost, type PersonaFolders, type ProposalPrResult, type ProposalVcs } from '../../improve/open-pr';
import { describeEarlierChange, EARLIER_CHANGE_MAX_DAYS, earlierChanges, type EarlierChange, type SpanCount } from '../../improve/earlier-changes';
import { goldenOutcomes, goldenSummary } from '../../improve/persona-golden';
import { lessonIdsIn, PERSONA_LESSONS } from '../../improve/persona-lessons';
import { gitPersonaQuestions, personaBranch, personaBranchPrefix, personaDryRun, PROPOSAL_COOLDOWN_DAYS, publishHistoryProblem, type PersonaGit, type PersonaProposal } from '../../improve/persona-proposals';
import { currentGateExpiry, describeGateExpirySource, describeWorkflowChange, MAX_GATE_EXPIRY_HOURS, windowProblem, WORKFLOW_RULES, workflowBranch, workflowDryRun, type WorkflowProposal } from '../../improve/workflow-proposals';
import { buildProposal, MIN_REPEATS, RULE_CODES, type EvidenceRun, type Proposal } from '../../improve/propose';
import { runCommand, runOrThrow, type CommandRunner } from '../../lib/run-command';
import { createLogger } from '../../logging/logger';
import type { TieredModels } from '../../ports/model';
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
  /** Present only when IMPROVE_CLASSIFY_MAX_RUNS is above 0: the model's labels for runs with no known cause. */
  modelClassification?: ModelClassification;
  /** Present only with IMPROVE_CLASSIFY_OPEN_PR=true and a model step that ran: labels for a code with a rule counted towards the proposal. */
  modelLabelsCounted?: true;
  /** Present only with `personas` in IMPROVE_PROPOSE_TARGETS: the lessons the factory would add to a persona, and why not where it would not (ADR 0147, step 3b). A dry run: nothing is written. */
  personaProposals?: PersonaProposal[];
  /** Present only when a persona pull request was opened, or one was already waiting (ADR 0147, step 4). */
  personaPullRequest?: { lessonId: string; pullRequest: string; alreadyProposed: boolean };
  /** Present only with `workflows` in IMPROVE_PROPOSE_TARGETS: the workflow changes the factory would make, and why not where it would not (ADR 0147, step 5). */
  workflowProposals?: WorkflowProposal[];
  /** Present only when a workflow pull request was opened, or one was already waiting (ADR 0147, step 5). */
  workflowPullRequest?: { rule: string; pullRequest: string; alreadyProposed: boolean };
  /** Present only when a pull request opened but its temporary worktree could not be removed. */
  cleanupWarnings?: string[];
  /** Present only with a target in IMPROVE_PROPOSE_TARGETS: each factory change in effect, with its causes before and after it (ADR 0147, step 6). */
  earlierChanges?: EarlierChange[];
}

export interface ImproveDeps {
  now: () => Date;
  runner: CommandRunner;
  vcsFor: (config: Config, provider: CodeHost, repoPath: string) => ProposalVcs;
  /** The model for the optional classification step, when the caller passes none. */
  modelsFor: (config: Config) => TieredModels;
  /** The persona dry run's git questions; by default plain git reads through `runner` (ADR 0147, step 3b). */
  personaGit?: PersonaGit;
  /** The golden replay's outcomes against given persona folders; by default the in-process replay (ADR 0147, step 4). */
  personaGolden?: (folders: PersonaFolders) => Promise<string[]>;
}

const DEFAULT_DEPS: ImproveDeps = {
  now: () => new Date(),
  runner: runCommand,
  vcsFor: (config, provider, repoPath) => gitProposalVcs(config, provider, repoPath, runCommand),
  // The command prints only through src/cli/output.ts, so the breaker's log lines are dropped.
  modelsFor: (config) => buildModels(config, createLogger('silent')),
};

/** Runs the model step inside a cost run of its own; the gateway passes CostTracking.trackRun (ADR 0135, Amendment 3). */
export type CostTrack = <T>(work: () => Promise<T>) => Promise<T>;

export interface ModelStepResult {
  classification?: ModelClassification;
  /** Why the step was skipped, in factory-made words. */
  note?: string;
}

export interface ImproveOptions {
  days?: string | undefined;
  openPr: boolean;
  database?: string;
  /** The gateway's metered models; the typed command builds its own. */
  models?: TieredModels;
  trackCost?: CostTrack;
  /** True skips the model step; the gateway passes the spending limit's state (COST_LIMIT). */
  spendReached?: () => boolean;
  /** Return the model step as `modelStep` instead of running it, so the timer can send its notice first. */
  deferModelStep?: boolean;
  /** Asked after a model step that ran before the proposal, just before the pull request; false skips the pull request (ADR 0135, Amendment 4). */
  stillIdle?: () => boolean;
  /** True only for the gateway's own timer: its shell and `.env` are the gateway's, so a value in effect from them is the one the gateway uses. */
  fromGateway?: boolean;
  /** The timer's answers from earlier runs, by job id; used only with IMPROVE_CLASSIFY_OPEN_PR, so a run is not paid for on every tick. */
  labelCache?: LabelCache;
}

/**
 * The report, and with `deferModelStep` the model step still to run (with IMPROVE_CLASSIFY_OPEN_PR=true it has run
 * already, and `modelStep` gives its result). `skipped` is set when `stillIdle` said no, so no pull request was opened.
 */
export type ImproveResult = CommandResult<ImproveData> & { modelStep?: () => Promise<ModelStepResult>; skipped?: 'busy' };

/** IMPROVE_CLASSIFY_OPEN_PR as set; a value that is not a yes or no counts as off here, and the model step then notes it. */
function countsModelLabels(env: Record<string, string | undefined>): boolean {
  const parsed = z.stringbool().safeParse(env.IMPROVE_CLASSIFY_OPEN_PR?.trim() ?? '');
  return parsed.success && parsed.data;
}

const STEP_FAILED_NOTE = 'the model step (IMPROVE_CLASSIFY_MAX_RUNS) failed, so none of its labels count towards a change (IMPROVE_CLASSIFY_OPEN_PR)';

/** The step's note and labels added to the report's data; nothing is added when the step did nothing. */
function withStep(data: ImproveData, step: ModelStepResult, counted: boolean): ImproveData {
  if (step.classification === undefined && step.note === undefined) return data;
  const notes = step.note === undefined ? data.notes : [...data.notes, step.note];
  return { ...data, notes, ...(step.classification === undefined ? {} : { modelClassification: step.classification, ...(counted ? { modelLabelsCounted: true as const } : {}) }) };
}

/**
 * The optional model step (ADR 0135, part 2b). Unset or 0 does nothing at all, so the report is exactly as before. It
 * never blocks the report: settings it cannot use give one note, and a model failure leaves runs unclassified.
 */
async function modelStep(env: Record<string, string | undefined>, jobs: readonly FailedJob[], options: ImproveOptions, deps: ImproveDeps, counting: boolean): Promise<ModelStepResult> {
  const raw = env.IMPROVE_CLASSIFY_MAX_RUNS?.trim();
  if (raw === undefined || raw === '' || raw === '0') return {};
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { note: `the model step (IMPROVE_CLASSIFY_MAX_RUNS) was skipped because the settings are not valid: ${error.issues.join('; ')}` };
  }
  if (config.IMPROVE_CLASSIFY_MAX_RUNS === 0) return {};
  if (options.spendReached?.() === true) return { note: 'the model step (IMPROVE_CLASSIFY_MAX_RUNS) was skipped because the spending limit (COST_LIMIT) is reached for this period' };
  let chosen: TieredModels;
  try {
    chosen = options.models ?? deps.modelsFor(config);
  } catch (error) {
    return { note: `the model step (IMPROVE_CLASSIFY_MAX_RUNS) was skipped because the model could not be set up: ${error instanceof Error ? error.message : 'unknown error'}` };
  }
  return { classification: await classifyUnclassified(jobs, chosen, config.IMPROVE_CLASSIFY_MAX_RUNS, {}, counting ? options.labelCache : undefined) };
}

/** Which targets IMPROVE_PROPOSE_TARGETS names; a list with an unknown name turns both off with a note, as the gateway would refuse to start. */
function targetsOf(env: Record<string, string | undefined>): { personas: boolean; workflows: boolean; note?: string } {
  const names = (env.IMPROVE_PROPOSE_TARGETS ?? '').split(',').map((name) => name.trim()).filter((name) => name !== '');
  const unknown = names.filter((name) => !(IMPROVE_PROPOSE_TARGET_IDS as readonly string[]).includes(name));
  if (unknown.length > 0) return { personas: false, workflows: false, note: `IMPROVE_PROPOSE_TARGETS names ${unknown.join(', ')}, which is not personas or workflows, so the persona and workflow dry runs were skipped` };
  return { personas: names.includes('personas'), workflows: names.includes('workflows') };
}

/** The code host's open pull request finder, when the settings name one; the dry run asks it only whether a proposal branch is still open. */
function openFinder(env: Record<string, string | undefined>, deps: ImproveDeps): ((repo: string, branch: string) => Promise<string | undefined>) | undefined {
  try {
    const config = loadConfig({ ...env, IMPROVE_CLASSIFY_MAX_RUNS: undefined, IMPROVE_CLASSIFY_OPEN_PR: undefined });
    const provider = config.VCS_PROVIDER;
    return provider === 'none' ? undefined : (repo, branch) => deps.vcsFor(config, provider, repo).findOpenPullRequest(branch);
  } catch {
    return undefined;
  }
}

const isSet = (value: string | undefined): value is string => value !== undefined && value.trim() !== '';

/**
 * The persona folders as the gateway would load them: the shell and `.env` first, then `agents.personasDir` from the
 * definition, then the shipped folder when scans are on with no adapter named (withDefaultScanner in env.ts).
 */
export function gatewayPersonaDirs(context: CliContext, env: Record<string, string | undefined>, definition: FactoryDefinition | undefined): { personasDir?: string; projectDir?: string } {
  const fromDefinition = definition === undefined ? {} : definitionToSettings(definition);
  const pick = (key: 'PERSONAS_DIR' | 'PERSONAS_PROJECT_DIR' | 'SCAN_ENABLED' | 'SCAN_ADAPTERS') => (isSet(env[key]) ? env[key].trim() : fromDefinition[key]?.trim());
  const scansOn = z.stringbool().safeParse(pick('SCAN_ENABLED') ?? '');
  const adapters = (pick('SCAN_ADAPTERS') ?? '').split(',').map((item) => item.trim()).filter((item) => item !== '');
  const personasDir = withDefaultScanner({ SCAN_ENABLED: scansOn.success && scansOn.data, SCAN_ADAPTERS: adapters, PERSONAS_DIR: pick('PERSONAS_DIR') }).PERSONAS_DIR;
  const projectDir = pick('PERSONAS_PROJECT_DIR');
  return { ...(personasDir === undefined ? {} : { personasDir: path.resolve(context.cwd, personasDir) }), ...(projectDir === undefined ? {} : { projectDir: path.resolve(context.cwd, projectDir) }) };
}

/** The persona section of the report; a git failure gives a note, never a failed report. */
async function personaSection(env: Record<string, string | undefined>, evidence: Evidence, definitionFile: string | undefined, dirs: { personasDir?: string; projectDir?: string }, now: Date, deps: ImproveDeps): Promise<{ proposals?: PersonaProposal[]; note?: string }> {
  const git = deps.personaGit ?? gitPersonaQuestions(deps.runner, `origin/${env.BASE_BRANCH?.trim() || 'main'}`, openFinder(env, deps));
  try {
    return { proposals: await personaDryRun({ jobs: evidence.jobs, loads: evidence.instructionLoads, now, personasDir: dirs.personasDir, projectDir: dirs.projectDir, definitionFile }, git) };
  } catch (error) {
    return { note: `the persona dry run (IMPROVE_PROPOSE_TARGETS=personas) stopped: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error'}` };
  }
}

/** The workflow section of the report; a git failure gives a note, never a failed report. */
async function workflowSection(env: Record<string, string | undefined>, local: Record<string, string | undefined>, evidence: Evidence, definitionFile: string | undefined, snapshot: { definition: FactoryDefinition; sha256: string } | undefined, dirs: { personasDir?: string; projectDir?: string }, now: Date, deps: ImproveDeps): Promise<{ proposals?: WorkflowProposal[]; note?: string }> {
  const git = deps.personaGit ?? gitPersonaQuestions(deps.runner, `origin/${env.BASE_BRANCH?.trim() || 'main'}`, openFinder(env, deps));
  try {
    return { proposals: await workflowDryRun({ jobs: evidence.jobs, loads: evidence.instructionLoads, now, definitionFile, ...(snapshot === undefined ? {} : { definition: snapshot.definition, definitionSha256: snapshot.sha256 }), gateExpiryHours: local.GATE_EXPIRY_HOURS, personasDir: dirs.personasDir, projectDir: dirs.projectDir }, git) };
  } catch (error) {
    return { note: `the workflow dry run (IMPROVE_PROPOSE_TARGETS=workflows) stopped: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error'}` };
  }
}

/**
 * The "Earlier changes" section: the changes in effect by the newest gateway start, each with its causes counted in
 * its own 30 days before and the time since, every span read on its own so one busy span cannot crowd out another.
 */
function earlierSection(database: string, evidence: Evidence, now: Date): EarlierChange[] | undefined {
  const loads = evidence.instructionLoads;
  if (loads === undefined) return undefined;
  try {
    return earlierChanges(loads, now, (fromIso, toIso) => readEvidence(database, fromIso, toIso).jobs);
  } catch (error) {
    if (error instanceof EvidenceFileError) return undefined;
    throw error;
  }
}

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
export async function improveProposeCommand(context: CliContext, options: ImproveOptions, deps: ImproveDeps = DEFAULT_DEPS): Promise<ImproveResult> {
  const days = parseDays(options.days);
  const env = contextEnv(context);
  const to = deps.now();
  const from = new Date(to.getTime() - days * DAY_MS);
  // The gateway's timer passes the file it has open; typed, a relative path resolves from the package folder, where `npm start` runs the gateway.
  const database = options.database ?? path.resolve(FACTORY_CHECKOUT_PATH, env.SQLITE_DB_PATH ?? './data/factory-memory.db');
  const targets = targetsOf(env);
  let evidence: Evidence = { jobs: [], lessons: [], notes: [] };
  let fileProblem: Problem | undefined;
  try {
    evidence = readEvidence(database, from.toISOString(), to.toISOString(), targets.personas || targets.workflows ? { instructionLoads: true } : {});
  } catch (error) {
    if (!(error instanceof EvidenceFileError)) throw error;
    fileProblem = { message: `${error.message}, so no runs were read`, fix: `${CLI} config set SQLITE_DB_PATH=./data/factory-memory.db   # or the path of your gateway's database file` };
  }
  const definitionFile = definitionPath(context, env);
  const loaded = definitionFile === undefined ? undefined : loadDefinition(definitionFile);
  const definition = loaded?.ok === true ? loaded.definition : undefined;
  // The shell and the settings file without the definition: a value set there wins, so factory.json is not the place to change it.
  const local = effectiveEnv(readEnvFile(context.envFile), context.env);
  const track = options.trackCost ?? ((work) => work());
  const counting = countsModelLabels(env);
  const runStep = () => track(() => modelStep(env, evidence.jobs, options, deps, counting));
  // With IMPROVE_CLASSIFY_OPEN_PR the labels can shape the proposal, so the step runs first; a throw counts as a failed step, never as labels.
  const early = counting ? await runStep().catch((): ModelStepResult => ({ note: STEP_FAILED_NOTE })) : undefined;
  const proposal = buildProposal(evidence.jobs, evidence.lessons, definition, { AGENT_TIMEOUT_MS: local.AGENT_TIMEOUT_MS }, labelsForProposal(early?.classification, evidence.jobs));
  // Off (the default) adds nothing and asks git nothing, so the report, its JSON and the timer's notice are as before.
  const personaDirs = gatewayPersonaDirs(context, env, definition);
  const personas = targets.personas ? await personaSection(env, evidence, definitionFile, personaDirs, to, deps) : {};
  // The values and the hash come from one read of the file, so a file changed in between cannot get another file's hash.
  const workflows = targets.workflows ? await workflowSection(env, local, evidence, definitionFile, loaded?.ok === true ? { definition: loaded.definition, sha256: loaded.sha256 } : undefined, personaDirs, to, deps) : {};
  const earlier = targets.personas || targets.workflows ? earlierSection(database, evidence, to) : undefined;
  const notes = [...evidence.notes, ...(targets.note === undefined ? [] : [targets.note]), ...(personas.note === undefined ? [] : [personas.note]), ...(workflows.note === undefined ? [] : [workflows.note])];
  const report: ImproveData = { window: { from: from.toISOString(), to: to.toISOString(), days }, dryRun: !options.openPr, database, ...(definitionFile === undefined ? {} : { definitionFile }), runsRead: evidence.jobs.length, notes, proposal, ...(personas.proposals === undefined ? {} : { personaProposals: personas.proposals }), ...(workflows.proposals === undefined ? {} : { workflowProposals: workflows.proposals }), ...(earlier === undefined ? {} : { earlierChanges: earlier }) };
  const data = early === undefined ? report : withStep(report, early, true);
  const validateFix = `${CLI} definition validate --file ${shellQuote(definitionFile ?? DEFAULT_DEFINITION_FILE)}`;
  const problems: Problem[] = [
    ...(fileProblem === undefined ? [] : [fileProblem]),
    ...(loaded?.ok === false ? [{ message: `${definitionFile ?? ''} is not a valid factory definition: ${loaded.problems.join('; ')}`, fix: validateFix }] : []),
    ...proposal.problems.map((message) => ({ message: `the proposed definition would not be valid: ${message}`, fix: validateFix })),
  ];
  const asked = problems.length === 0 && options.openPr;
  // The persona pull request comes after the definition's, and only when `personas` is a target: off, this is the same as before.
  const opened = async (ask: boolean, current: ImproveData, found: Problem[]): Promise<CommandResult<ImproveData>> => {
    const result: CommandResult<ImproveData> = ask ? await openPr(context, current, deps) : { command: 'improve propose', exitCode: found.length > 0 ? 1 : 0, data: current, problems: found };
    if (!ask || (!targets.personas && !targets.workflows)) return result;
    // With persona or workflow targets the definition's "nothing to propose" is about its rule table only, so it says so.
    const scoped = { ...result, ...(result.notes === undefined ? {} : { notes: result.notes.map((note) => (note.message === NO_DEFINITION_CHANGE ? { ...note, message: 'no change to factory.json to propose, so no pull request was opened for it' } : note)) }) };
    const afterPersona = targets.personas ? await openPersonaPr(context, scoped, personaDirs, options, deps) : scoped;
    return targets.workflows ? openWorkflowPr(context, afterPersona, local.GATE_EXPIRY_HOURS, evidence.jobs, options, deps) : afterPersona;
  };
  if (early !== undefined) {
    const done = () => Promise.resolve(early);
    // The step took up to CLASSIFY_TOTAL_MS, so the timer's idle check from before it is stale; it is asked again here.
    if (asked && proposal.changes.length > 0 && options.stillIdle?.() === false) return { command: 'improve propose', exitCode: 0, data, problems: [], skipped: 'busy', ...(options.deferModelStep === true ? { modelStep: done } : {}) };
    const result = await opened(asked, data, problems);
    return options.deferModelStep === true ? { ...result, modelStep: done } : result;
  }
  const result = await opened(asked, data, problems);
  // After the pull request, never before: the step can take minutes, which would make the timer's idle check stale, and its labels are never in the pull request.
  if (options.deferModelStep === true) return { ...result, modelStep: runStep };
  return { ...result, data: withStep(result.data, await runStep(), false) };
}

const NO_DEFINITION_CHANGE = 'no change to propose, so no pull request was opened';

/** A pull request that opened, with the clean-up warning (a worktree left behind) kept beside it, never in its place. */
const withCleanup = (data: ImproveData, outcome: ProposalPrResult): ImproveData => ('cleanupWarning' in outcome && outcome.cleanupWarning !== undefined ? { ...data, cleanupWarnings: [...(data.cleanupWarnings ?? []), outcome.cleanupWarning] } : data);

async function openPr(context: CliContext, data: ImproveData, deps: ImproveDeps): Promise<CommandResult<ImproveData>> {
  const failed = (problem: Problem): CommandResult<ImproveData> => ({ command: 'improve propose', exitCode: 1, data, problems: [problem] });
  const file = data.definitionFile;
  if (file === undefined) return failed({ message: '--open-pr needs a factory.json in a git repository; none was found', fix: `${CLI} config set FACTORY_DEFINITION=/path/to/repo/factory.json` });
  if (data.proposal.changes.length === 0) return { command: 'improve propose', exitCode: 0, data, problems: [], notes: [{ message: NO_DEFINITION_CHANGE, fix: 'nothing to do' }] };
  let config: Config;
  try {
    // The model step's settings are checked by the step itself, and a bad value there only skips the step; it must not stop the pull request.
    config = loadConfig({ ...contextEnv(context), IMPROVE_CLASSIFY_MAX_RUNS: undefined, IMPROVE_CLASSIFY_OPEN_PR: undefined });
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
    return { command: 'improve propose', exitCode: 0, data: withCleanup({ ...data, pullRequest: opened.pullRequest, alreadyProposed: opened.status === 'already_proposed' }, opened), problems: [] };
  } catch (error) {
    if (error instanceof LeftoverBranchError) return failed({ message: `${error.message}. Delete it to propose the change again; first check it holds nothing you want to keep`, fix: `git -C ${shellQuote(repoPath)} push origin --delete ${error.branch}` });
    return failed({ message: `could not open the pull request: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error'}`, fix: `${CLI} improve propose   # read the dry-run report, fix the cause, then add --open-pr again` });
  }
}

/** What the report says about a lesson it would propose but cannot open yet, because the owner has not approved the words. */
const unapprovedNote = (item: PersonaProposal) => `no pull request for lesson ${item.lessonId}: its wording is not approved yet (approved: false in src/improve/persona-lessons.ts), so the factory will not put it in front of a reviewer`;

/**
 * Where a persona or workflow pull request goes: the settings, the code host and the repository, with the same
 * named-checkout boundary as the definition's pull request (a link into another repository is refused).
 */
async function publishPlace(context: CliContext, file: string | undefined, kind: 'persona' | 'workflow', deps: ImproveDeps): Promise<{ config: Config; provider: CodeHost; repoPath: string } | { problem: Problem }> {
  if (file === undefined) return { problem: { message: `a ${kind} pull request needs a factory.json in the same git repository; none was found`, fix: `${CLI} config set FACTORY_DEFINITION=/path/to/repo/factory.json` } };
  let config: Config;
  try {
    config = loadConfig({ ...contextEnv(context), IMPROVE_CLASSIFY_MAX_RUNS: undefined, IMPROVE_CLASSIFY_OPEN_PR: undefined });
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    return { problem: { message: error.issues.join('; '), fix: `${CLI} config check` } };
  }
  const provider = config.VCS_PROVIDER;
  if (provider === 'none') return { problem: { message: `a ${kind} pull request needs a code host; VCS_PROVIDER is none`, fix: `${CLI} config set VCS_PROVIDER=github` } };
  let repoPath: string;
  try {
    repoPath = fs.realpathSync((await runOrThrow(deps.runner, 'git', ['rev-parse', '--show-toplevel'], { cwd: path.dirname(file), timeoutMs: 30_000 })).stdout.trim());
  } catch {
    return { problem: { message: `${file} is not inside a git repository, so there is nothing to open a pull request on`, fix: `git -C ${shellQuote(path.dirname(file))} status` } };
  }
  const named = repositoryAbove(path.resolve(path.dirname(file)));
  if (named === undefined || fs.realpathSync(named) !== repoPath) return { problem: { message: `${file} is reached through a link into the repository at ${repoPath}, so no ${kind} pull request was opened`, fix: `${setFix('FACTORY_DEFINITION', path.join(named ?? repoPath, DEFAULT_DEFINITION_FILE))}   # a definition file inside the repository, not a link to another one` } };
  return { config, provider, repoPath };
}

/**
 * Opens one pull request for the first workflow change the dry run would propose (ADR 0147, step 5), through
 * openProposalPr: base bytes checked, the cool-down asked again of the fetched base, the allow-list, no merge.
 */
async function openWorkflowPr(context: CliContext, result: CommandResult<ImproveData>, gateExpiryHours: string | undefined, jobs: readonly FailedJob[], options: ImproveOptions, deps: ImproveDeps): Promise<CommandResult<ImproveData>> {
  const chosen = (result.data.workflowProposals ?? []).find((item) => item.status === 'would-propose');
  const rule = chosen === undefined ? undefined : WORKFLOW_RULES.find((candidate) => candidate.id === chosen.rule);
  if (chosen === undefined || rule === undefined || chosen.file === undefined || chosen.sha256 === undefined || chosen.to === undefined) return result;
  const withNote = (note: string): CommandResult<ImproveData> => ({ ...result, data: { ...result.data, notes: [...result.data.notes, note] } });
  const failed = (problem: Problem): CommandResult<ImproveData> => ({ ...result, exitCode: 1, problems: [...result.problems, problem] });
  // A typed run reads its own shell and `.env`, which the gateway may not share; only a value written in the plan section is read alike by both.
  if (rule.id === 'W1' && options.fromGateway !== true) return withNote(`no pull request for workflow rule W1: switching the plan stage on needs GATE_APPROVE_TOKEN set and the job ledger on (JOB_LEDGER_ENABLED) where the gateway runs, or the gateway will not start, and this command may not share the gateway's settings. The gateway's own timer (IMPROVE_PROPOSE_OPEN_PR=true) can open this, after checking its own settings`);
  if (rule.id === 'W2' && options.fromGateway !== true && chosen.fromSource !== 'section') return withNote(`no pull request for workflow rule ${rule.id}: the plan gate's expiry is ${describeGateExpirySource(chosen.from ?? 0, chosen.fromSource ?? 'default')}, and this command may not share the gateway's settings, so it cannot be sure ${chosen.to} hours is longer than what the gateway uses. The gateway's own timer (IMPROVE_PROPOSE_OPEN_PR=true) can open this, or set workflows.ticketToPr.plan.gate.expiryHours in factory.json`);
  // One factory.json proposal at a time: the rule table's pull request opened in this run comes first.
  if (result.data.pullRequest !== undefined && result.data.alreadyProposed !== true) return withNote(`no pull request for workflow rule ${rule.id}: this run opened another factory.json proposal, and only one is open at a time; the next run looks again`);
  if (options.stillIdle?.() === false) return withNote(`no pull request for workflow rule ${rule.id}: a ticket or scan started; the next run tries again`);
  const place = await publishPlace(context, result.data.definitionFile, 'workflow', deps);
  if ('problem' in place) return failed(place.problem);
  const { config, provider, repoPath } = place;
  // The plan stage refuses to start without these (ADR 0130), so W1 is never opened for a gateway that could not start with it; only whether the token is set is read.
  const startup = rule.id === 'W1' ? planStageStartupProblems(config, { maxAttempts: 1, maxRevisions: 1 }) : [];
  if (startup.length > 0) return withNote(`no pull request for workflow rule W1: the gateway could not start with the plan stage on: ${startup.join('; ')}`);
  const git = deps.personaGit ?? gitPersonaQuestions(deps.runner, 'HEAD');
  const now = deps.now();
  const lesson = chosen.lesson;
  try {
    const outcome = await openProposalPr(
      {
        kind: 'workflow',
        relativeFile: chosen.file,
        branch: workflowBranch(rule, chosen.to),
        field: rule.field,
        to: chosen.to,
        baseSha256: chosen.sha256,
        // The worktree holds the base as just fetched; the dry run's cached ref may be older.
        historyProblem: async (worktree) => {
          const landed = await git.landedAt(worktree, chosen.file ?? '');
          if (landed !== undefined && now.getTime() - Date.parse(landed) < PROPOSAL_COOLDOWN_DAYS * DAY_MS) return `${chosen.file ?? ''} last changed on the base branch at ${landed}; no new workflow proposal until ${PROPOSAL_COOLDOWN_DAYS} days after that`;
          // W1 is lesson first: the lesson's exact line must be on the base branch as just fetched, not only in a local copy.
          const lessonCopy = lesson === undefined ? undefined : path.join(worktree, lesson.file);
          if (lesson !== undefined && (lessonCopy === undefined || !fs.existsSync(lessonCopy) || !lessonIdsIn(fs.readFileSync(lessonCopy, 'utf8')).includes(lesson.id))) return `lesson ${lesson.id} is not in ${lesson.file} on the base branch, and the plan stage is proposed only after the lesson was tried`;
          // The landing dates on the fetched base can be later than the cached ones, so the window and the count are checked again.
          return windowProblem(git, worktree, chosen, jobs);
        },
        beforePush: () => options.stillIdle?.() !== false,
        // Another run (typed or timed) may have opened a factory.json proposal since the dry run looked.
        beforePushProblem: async () => {
          const others = (await git.remoteBranches(repoPath, 'factory-improve/')).filter((name) => !name.startsWith('factory-improve/persona-'));
          return others.length > 0 ? `a factory.json proposal branch is on the remote (${others.join(', ')}), and only one factory.json proposal is open at a time` : undefined;
        },
        effectiveBefore: (base) => currentGateExpiry(base, gateExpiryHours),
        title: rule.id === 'W1' ? 'Factory improvement: a person approves each plan before coding starts (rule W1)' : `Factory improvement: plan gate waits ${String(chosen.to)} hours instead of ${chosen.from ?? ''} (rule ${rule.id})`,
        body: workflowPrBody(result.data, chosen),
      },
      deps.vcsFor(config, provider, repoPath),
    );
    return { ...result, data: withCleanup({ ...result.data, workflowPullRequest: { rule: rule.id, pullRequest: outcome.pullRequest, alreadyProposed: outcome.status === 'already_proposed' } }, outcome) };
  } catch (error) {
    if (error instanceof ProposalStoppedError) return withNote(`no pull request for workflow rule ${rule.id}: ${error.message}; nothing was pushed, and the next run tries again`);
    if (error instanceof LeftoverBranchError) return failed({ message: `${error.message}. Delete it to propose the change again; first check it holds nothing you want to keep`, fix: `git -C ${shellQuote(repoPath)} push origin --delete ${error.branch}` });
    return failed({ message: `could not open the workflow pull request: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error'}`, fix: `${CLI} improve propose   # read the dry-run report, fix the cause, then add --open-pr again` });
  }
}

/** Only factory-made values: the rule id, the field and its two values, the fault code with its fixed meaning, counts, dates and evidence ids (ADR 0147). */
export function workflowPrBody(data: ImproveData, item: WorkflowProposal): string {
  const since = item.lesson === undefined
    ? `That time is the later of two: when the gateway first ran with \`${item.file ?? ''}\` as it is now, and when that file last landed on the base branch.`
    : `That time is the latest of four: when the gateway first ran with \`${item.file ?? ''}\` as it is now, when that file last landed on the base branch, when the gateway first ran with lesson \`${item.lesson.id}\` in \`${item.lesson.file}\`, and when that file last landed. So every one of these runs had the lesson, and it did not stop the failure.`;
  const change = item.rule === 'W1'
    ? [
        `Rule W1, a fixed rule in \`src/improve/workflow-proposals.ts\`: set \`${item.field}\` to true. Before: the plan stage is off (the field is unset or false).`,
        '',
        "What it means for each ticket: before any code is written, a planner agent writes a plan and a person approves it, edits it or asks for changes at the plan gate. **Every new ticket sent to the gateway's ticket webhook (the `/webhooks/jira-or-ado` route) will wait for a person to approve its plan.** Tickets from chat intake and other routed sources (`POST /sources/:id`), scan tickets, defect fixes, pull-request feedback runs and resumed runs do not plan (ADR 0130). This adds a human check and removes none.",
        '',
        `The cheaper fix came first: lesson \`${item.lesson?.id ?? ''}\` is in the agent's instructions, and the failure kept repeating after it took effect.`,
        '',
        'The plan stage needs `GATE_APPROVE_TOKEN` set and the job ledger on (`JOB_LEDGER_ENABLED`); the gateway checked both before opening this. If either is removed later, the gateway refuses to start with a Fix line.',
        '',
        'Before the commit, the factory checked that every changed field is on its allow-list and moves only towards more care. No text from any run was used.',
      ].join('\n')
    : `Rule ${item.rule}, a fixed rule in \`src/improve/workflow-proposals.ts\`: set \`${item.field}\` to ${String(item.to ?? '')} hours. Before: ${describeGateExpirySource(item.from ?? 0, item.fromSource ?? 'default')}. A person gets longer to answer the plan gate before it expires; no check is skipped or weakened. The value is doubled and never goes above ${MAX_GATE_EXPIRY_HOURS} hours (a week). Before the commit, the factory checked that every changed field is on its allow-list and moves only towards more care. No text from any run was used.`;
  return [
    `The factory read its failed and held runs from ${data.window.from} to ${data.window.to}. ${item.code} repeated on ${item.tickets ?? 0} different tickets after ${item.countsFrom ?? ''}. ${since} This pull request changes one field in that file and nothing else. Nothing merges by itself: a person reviews it.`,
    '',
    '## The change',
    '',
    change,
    '',
    '## Evidence: the runs that motivated it',
    '',
    `### ${item.code} on ${item.tickets ?? 0} tickets`,
    '',
    `What it means: ${item.meaning}`,
    '',
    'A job id is the job ledger row (see the Dashboard or `GET /jobs`); a ticket id is shown in its branch-safe form.',
    '',
    ...(item.runs ?? []).map((run) => `- job \`${run.jobId}\`, ticket \`${run.ticket}\`, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, work kept on \`${run.branch}\``}`),
    '',
    `Opened by \`${CLI} improve propose --open-pr\`. See ADR 0147 in the factory's docs/decisions.`,
  ].join('\n');
}

/**
 * Opens one pull request for the first approved lesson the dry run would propose (ADR 0147, step 4), through the same
 * openProposalPr as the definition: base bytes checked, folders loaded again, golden replay before and after, no merge.
 */
async function openPersonaPr(context: CliContext, result: CommandResult<ImproveData>, dirs: { personasDir?: string; projectDir?: string }, options: ImproveOptions, deps: ImproveDeps): Promise<CommandResult<ImproveData>> {
  const ready = (result.data.personaProposals ?? []).filter((item) => item.status === 'would-propose');
  if (ready.length === 0) return result;
  const notes = ready.filter((item) => !item.approved).map(unapprovedNote);
  const withNotes = (data: ImproveData, extra: string[] = []): ImproveData => ({ ...data, notes: [...data.notes, ...notes, ...extra] });
  const chosen = ready.find((item) => item.approved);
  const lesson = chosen === undefined ? undefined : PERSONA_LESSONS.find((candidate) => candidate.id === chosen.lessonId);
  if (chosen === undefined || lesson === undefined || chosen.file === undefined || chosen.sha256 === undefined || dirs.personasDir === undefined) return { ...result, data: withNotes(result.data) };
  const failed = (problem: Problem): CommandResult<ImproveData> => ({ ...result, exitCode: 1, data: withNotes(result.data), problems: [...result.problems, problem] });
  // Ask again: the dry run and the definition's pull request took time, and a ticket may have started since.
  if (options.stillIdle?.() === false) return { ...result, data: withNotes(result.data, [`no pull request for lesson ${chosen.lessonId}: a ticket or scan started; the next run tries again`]) };
  const place = await publishPlace(context, result.data.definitionFile, 'persona', deps);
  if ('problem' in place) return failed(place.problem);
  const { config, provider, repoPath } = place;
  const git = deps.personaGit ?? gitPersonaQuestions(deps.runner, 'HEAD');
  const inWorktree = (dir: string, worktree: string) => {
    const relative = path.relative(repoPath, fs.realpathSync(dir));
    return relative.startsWith('..') || path.isAbsolute(relative) ? dir : path.join(worktree, relative);
  };
  const { personasDir, projectDir } = dirs;
  try {
    const outcome = await openProposalPr(
      {
        kind: 'persona',
        relativeFile: chosen.file,
        branch: personaBranch(lesson),
        lessonId: lesson.id,
        baseSha256: chosen.sha256,
        foldersIn: (worktree) => ({ defaultsDir: inWorktree(personasDir, worktree), ...(projectDir === undefined || !fs.existsSync(projectDir) ? {} : { projectDir: inWorktree(projectDir, worktree) }) }),
        goldenOutcomes: deps.personaGolden ?? goldenOutcomes,
        // The worktree holds the base as just fetched, which the dry run's cached ref may not have caught up with.
        historyProblem: (worktree) => publishHistoryProblem(git, worktree, chosen.file ?? '', lesson.id, deps.now()),
        beforePush: () => options.stillIdle?.() !== false,
        // One proposal per persona file at a time: another run (typed or timed) may have pushed a different lesson since the dry run looked.
        beforePushProblem: async () => {
          const others = (await git.remoteBranches(repoPath, personaBranchPrefix(lesson.persona))).filter((name) => name.startsWith(personaBranchPrefix(lesson.persona)));
          return others.length > 0 ? `a proposal branch for the ${lesson.persona} persona is on the remote (${others.join(', ')}), and only one proposal per persona file is open at a time` : undefined;
        },
        title: `Factory improvement: lesson ${lesson.id} for the ${lesson.persona} persona`,
        body: (golden) => personaPrBody(result.data, chosen, golden),
      },
      deps.vcsFor(config, provider, repoPath),
    );
    return { ...result, data: withCleanup({ ...withNotes(result.data), personaPullRequest: { lessonId: lesson.id, pullRequest: outcome.pullRequest, alreadyProposed: outcome.status === 'already_proposed' } }, outcome) };
  } catch (error) {
    if (error instanceof ProposalStoppedError) return { ...result, data: withNotes(result.data, [`no pull request for lesson ${chosen.lessonId}: ${error.message}; nothing was pushed, and the next run tries again`]) };
    if (error instanceof LeftoverBranchError) return failed({ message: `${error.message}. Delete it to propose the lesson again; first check it holds nothing you want to keep`, fix: `git -C ${shellQuote(repoPath)} push origin --delete ${error.branch}` });
    return failed({ message: `could not open the persona pull request: ${error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error'}`, fix: `${CLI} improve propose   # read the dry-run report, fix the cause, then add --open-pr again` });
  }
}

/** Only factory-made values: the lesson id and the table's line, the fault code with its fixed meaning, counts, dates and evidence ids (ADR 0147). */
export function personaPrBody(data: ImproveData, item: PersonaProposal, golden: readonly string[]): string {
  const replay = goldenSummary(golden);
  const why = replay.policyStops === replay.stopped ? " (a persona refused a file outside its policy: the coder's file policy does not allow the file those tickets change)" : '';
  const stoppedPart = replay.stopped === 0 ? '' : ` and ${replay.stopped} stopped with the same error both times${why}`;
  return [
    `The factory read its failed and held runs from ${data.window.from} to ${data.window.to}. ${item.code} repeated on ${item.tickets ?? 0} different tickets after ${item.countsFrom ?? ''}. That time is the later of two: when the gateway first ran with \`${item.file ?? ''}\` as it is now, and when that file last landed on the base branch. This pull request adds one line to that file and changes nothing else. Nothing merges by itself: a person reviews it.`,
    '',
    '## The line',
    '',
    `Lesson \`${item.lessonId}\` for the ${item.persona} persona, taken from the fixed table in \`src/improve/persona-lessons.ts\`, where a person wrote and approved it. No text from any run was used.`,
    '',
    '```',
    item.line,
    '```',
    '',
    `It goes at the end of the \`## Lessons from failures\` section. The front matter (tools, file policy, tier, output shape) is unchanged, and the persona folders still load as the gateway loads them.`,
    '',
    '## Evidence: the runs that motivated it',
    '',
    `### ${item.code} on ${item.tickets ?? 0} tickets`,
    '',
    `What it means: ${item.meaning}`,
    '',
    'A job id is the job ledger row (see the Dashboard or `GET /jobs`); a ticket id is shown in its branch-safe form.',
    '',
    ...(item.runs ?? []).map((run) => `- job \`${run.jobId}\`, ticket \`${run.ticket}\`, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, work kept on \`${run.branch}\``}`),
    '',
    '## Golden replay',
    '',
    `Before the push, the ${replay.total} golden ${replay.total === 1 ? 'ticket' : 'tickets'} (\`npm run replay:golden\`) ran in process twice: against the persona folders without the line, and with it. ${replay.completed} ran to the end${stoppedPart}. Each ticket's outcome was the same both times. The replay's scripted agent does not read a persona's words, so this only proves the folders still load and nothing the replay sees changed; it does not show that the line helps.`,
    '',
    `Opened by \`${CLI} improve propose --open-pr\`. See ADR 0147 in the factory's docs/decisions.`,
  ].join('\n');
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

/** What a reader is told about a run the model labelled; the same words in the report, the pull request and the notice. */
const BY_MODEL = 'labelled by the model, not by the fixed rules';

/** `, labelled by the model, not by the fixed rules` on a run the model sorted (ADR 0135, Amendment 4); nothing on any other. */
function byModelMark(run: EvidenceRun): string {
  return run.labelledBy === 'model' ? `, ${BY_MODEL}` : '';
}

/** Only factory-made values (fault codes and their fixed meaning, job ids, branch-safe ticket ids): run reasons can quote a ticket, so they are never copied here (ADR 0135). */
export function prBody(data: ImproveData, relativeFile: string): string {
  const changes = data.proposal.changes.map((change) => `- ${change.label} (\`${change.field}\`): ${change.from} to ${change.to}, that is ${change.plain}, because of ${change.cause} (explained under Evidence). ${change.why}.`);
  const groups = data.proposal.repeated.filter((group) => data.proposal.changes.some((change) => change.cause === group.code));
  const evidence = groups.flatMap((group) => [`### ${group.code} on ${group.tickets} tickets`, '', `What it means: ${group.meaning}`, '', ...group.runs.map((run) => `- job \`${run.jobId}\`, ticket \`${run.ticket}\`, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, work kept on \`${run.branch}\``}${byModelMark(run)}`), '']);
  const byModel = groups.some((group) => group.runs.some((run) => run.labelledBy === 'model'))
    ? [`A line marked "${BY_MODEL}" is a run the fixed rules could not explain (fault code \`UNCLASSIFIED\`) that a model sorted into this cause, because \`IMPROVE_CLASSIFY_OPEN_PR\` is on. The model read the run's own error text, so check those runs first. A ticket counts once, however many of its runs are listed.`, '']
    : [];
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
    ...byModel,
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
    lines.push(...group.runs.map((run) => `    evidence: job ${run.jobId}, ticket ${run.ticket}, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, kept on ${run.branch}`}${byModelMark(run)}`));
    lines.push(change === undefined ? `    proposed change: none; ${outside === undefined ? 'this cause needs a person to decide (see "What it means")' : `the setting is outside factory.json. ${outside.advice}`}` : `    proposed change: ${change.label} (${change.field}) from ${change.from} to ${change.to}, that is ${change.plain}. ${change.why}`);
  }
  if (proposal.rare.length > 0) lines.push(`Seen on fewer than ${MIN_REPEATS} tickets (not acted on): ${proposal.rare.map((item) => `${item.code} (${item.tickets})`).join(', ')}`);
  if (proposal.lessons.length > 0) {
    lines.push('Lessons whose runs were held more often than helped (lessons are not in factory.json; read or reset them in the lesson store):');
    lines.push(...proposal.lessons.map((lesson) => `  lesson ${lesson.id} (${lesson.category}): ${lesson.status}, helped ${lesson.helped}, missed ${lesson.missed}`));
  }
  if (data.personaProposals !== undefined) lines.push(...formatPersonaProposals(data.personaProposals, data.personaPullRequest !== undefined));
  if (data.workflowProposals !== undefined) lines.push(...formatWorkflowProposals(data.workflowProposals, data.workflowPullRequest !== undefined));
  if (data.earlierChanges !== undefined) lines.push(...formatEarlierChanges(data.earlierChanges));
  if (data.modelClassification !== undefined) lines.push(...formatModelClassification(data.modelClassification, data.modelLabelsCounted === true));
  lines.push(...(data.cleanupWarnings ?? []).map((warning) => `Warning: ${warning}`));
  if (data.workflowPullRequest !== undefined) lines.push(data.workflowPullRequest.alreadyProposed ? `Already proposed: workflow rule ${data.workflowPullRequest.rule} is waiting for review in ${pullRequestName(data.workflowPullRequest.pullRequest)}. Nothing was pushed.` : `Opened ${pullRequestName(data.workflowPullRequest.pullRequest)} for workflow rule ${data.workflowPullRequest.rule}`);
  if (data.personaPullRequest !== undefined) lines.push(data.personaPullRequest.alreadyProposed ? `Already proposed: lesson ${data.personaPullRequest.lessonId} is waiting for review in ${pullRequestName(data.personaPullRequest.pullRequest)}. Nothing was pushed.` : `Opened ${pullRequestName(data.personaPullRequest.pullRequest)} for lesson ${data.personaPullRequest.lessonId}`);
  if (data.pullRequest !== undefined) lines.push(data.alreadyProposed === true ? `Already proposed: this change is waiting for review in ${pullRequestName(data.pullRequest)}. Nothing was pushed.` : `Opened ${pullRequestName(data.pullRequest)}`);
  else if (proposal.changes.length > 0 && data.dryRun) lines.push(data.definitionFile === undefined ? 'No factory.json was found, so the change cannot be written; set FACTORY_DEFINITION to the definition file.' : `To open this as a pull request against ${data.definitionFile}: ${CLI} improve propose --open-pr`);
  return lines.join('\n');
}

/** Only factory-made values: rule ids, fields and numbers, fault codes with their fixed meaning, paths, dates, counts and evidence ids. */
function formatWorkflowProposals(proposals: readonly WorkflowProposal[], prOpened: boolean): string[] {
  const lines = [`Workflow changes in factory.json (IMPROVE_PROPOSE_TARGETS=workflows; ${prOpened ? 'one pull request was asked for, named below; no other file is written' : 'a dry run: no file is written and no pull request is opened'}):`];
  if (proposals.length === 0) lines.push(`  none: no cause with a workflow rule repeated on ${MIN_REPEATS} or more tickets`);
  for (const item of proposals) {
    lines.push(`  rule ${item.rule} for ${item.code}: ${item.to === undefined ? item.field : describeWorkflowChange(item)}. What it means: ${item.meaning}`);
    lines.push(`    ${item.status === 'would-propose' ? 'would propose' : `not proposed (${item.status})`}: ${item.detail}`);
    const window = item.lesson === undefined
      ? 'the later of when the gateway first loaded the file as it is now and when it last landed on the base branch'
      : `the latest of four: when the gateway first loaded ${item.file ?? 'factory.json'} as it is now, when it last landed on the base branch, when the gateway first loaded lesson ${item.lesson.id}, and when ${item.lesson.file} last landed`;
    if (item.countsFrom !== undefined) lines.push(`    runs count from ${item.countsFrom} (${window}): ${item.tickets ?? 0} tickets`);
    lines.push(...(item.runs ?? []).map((run) => `    evidence: job ${run.jobId}, ticket ${run.ticket}, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, kept on ${run.branch}`}`));
  }
  return lines;
}

/** Only factory-made values: lesson ids, fields and values, fault codes with their fixed meaning, dates and counts. */
function formatEarlierChanges(changes: readonly EarlierChange[]): string[] {
  const lines = ['Earlier changes in effect (how often their causes came back before and after each took effect; small counts prove little, and other changes land too, so a drop is not proof that a change helped):'];
  if (changes.length === 0) lines.push('  none: no factory lesson is in a persona file, and the plan stage is off with no plan gate expiry set, by the newest gateway start');
  const days = (count: SpanCount) => `${count.days} ${count.days === 1 ? 'day' : 'days'}`;
  const span = (count: SpanCount, when: string) => {
    if (count.incomplete === 'not-read') return `not read: that span is more than ${EARLIER_CHANGE_MAX_DAYS} days ago`;
    if (count.incomplete === 'row-limit') return `not known exactly for the ${days(count)} ${when}: the ledger read stopped at its limit of ${MAX_JOBS} runs, so at least ${count.tickets} ${count.tickets === 1 ? 'ticket' : 'tickets'}`;
    if (count.incomplete === 'too-old') return `not known exactly for the ${days(count)} ${when}: that span starts more than ${EARLIER_CHANGE_MAX_DAYS} days ago, further back than the report reads, so at least ${count.tickets} ${count.tickets === 1 ? 'ticket' : 'tickets'}`;
    return `${count.tickets} ${count.tickets === 1 ? 'ticket' : 'tickets'} in the ${days(count)} ${when}`;
  };
  for (const change of changes) {
    lines.push(`  ${describeEarlierChange(change)}, for ${change.codes.map((item) => item.code).join(' or ')}: in effect since ${change.activeSince}. Before: ${span(change.before, 'before')}. After: ${span(change.after, 'since')}.`);
    lines.push(...change.codes.map((item) => `    ${item.code} means: ${item.meaning}`));
  }
  return lines;
}

/** What the dry run says about a lesson the owner has not approved yet. */
export const DRAFT_WORDING = 'draft wording, awaiting approval';

/** Only factory-made values: lesson ids and the table's fixed line, fault codes with their fixed meaning, paths, dates, counts and evidence ids; never run text. */
function formatPersonaProposals(proposals: readonly PersonaProposal[], prOpened: boolean): string[] {
  const lines = [`Lessons for the agents' instructions (IMPROVE_PROPOSE_TARGETS=personas; ${prOpened ? 'one pull request was asked for, named below; no other file is written' : 'a dry run: no file is written and no pull request is opened'}):`];
  if (proposals.length === 0) lines.push(`  none: no cause with a lesson in the fixed table repeated on ${MIN_REPEATS} or more tickets`);
  for (const item of proposals) {
    lines.push(`  ${item.lessonId} for the ${item.persona} persona, for ${item.code}. What it means: ${item.meaning}`);
    lines.push(`    line: ${item.line}${item.approved ? '' : ` (${DRAFT_WORDING})`}`);
    lines.push(`    ${item.status === 'would-propose' ? 'would propose' : `not proposed (${item.status})`}: ${item.detail}`);
    if (item.countsFrom !== undefined) lines.push(`    runs count from ${item.countsFrom} (the later of when the gateway first loaded the file as it is now and when it last landed on the base branch): ${item.tickets ?? 0} tickets`);
    lines.push(...(item.runs ?? []).map((run) => `    evidence: job ${run.jobId}, ticket ${run.ticket}, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, kept on ${run.branch}`}`));
  }
  return lines;
}

/** Only factory-made values: fault codes with their fixed meaning and the evidence ids; never the run text the model read. */
function formatModelClassification(result: ModelClassification, counted: boolean): string[] {
  const use = counted
    ? `With IMPROVE_CLASSIFY_OPEN_PR on, a label counts towards a proposed change only for a cause the rule table has a change for (${RULE_CODES.join(', ')}) and on ${MIN_REPEATS} or more different tickets; every other label is a suggestion for a person.`
    : "The model's labels are suggestions for a person; they never change factory.json.";
  const lines = [`Runs with no known cause (UNCLASSIFIED) sent to the model: ${result.sent} of ${result.unclassified} (IMPROVE_CLASSIFY_MAX_RUNS, the most sent per report, is ${result.maxRuns}). ${use}`];
  for (const group of result.groups) {
    lines.push(`  the model suggests ${group.code} on ${group.tickets} ${group.tickets === 1 ? 'ticket' : 'tickets'}. What it means: ${group.meaning}`);
    lines.push(...group.runs.map((run) => `    evidence: job ${run.jobId}, ticket ${run.ticket}, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, kept on ${run.branch}`}`));
  }
  if (result.stoppedAtTimeLimit) lines.push(`  stopped at the time limit for the whole step (${CLASSIFY_TOTAL_MS / 60_000} minutes); runs not yet sent stay unclassified${counted ? ', and none of the labels above count towards a change' : ''}`);
  if (result.reused !== undefined && result.reused > 0) lines.push(`  answers reused from earlier timed runs, not sent again: ${result.reused}`);
  if (result.left > 0) lines.push(`  left unclassified: ${result.left} (the model failed, timed out, or answered with a code not on the list)`);
  return lines;
}
