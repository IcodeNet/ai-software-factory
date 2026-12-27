import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../config/env';
import { parseDefinition } from '../definition/load';
import { runOrThrow, type CommandRunner } from '../lib/run-command';
import { gitAuthEnv, GitWorkspace, type VcsProvider } from '../vcs/git-workspace';
import { createOpenPullRequestFinder, createPullRequestOpener } from '../vcs/pull-request';
import { parsePersona } from '../personas/loader';
import { addLesson, checkPersonaFolders } from './persona-lessons';
import type { FactoryDefinition } from '../definition/schema';
import type { Proposal } from './propose';
import { withField, workflowChangeProblems } from './workflow-proposals';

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
  // A local branch of this run's own, so two runs that overlap (typed and timed) never share one and push each other's commit; the remote name is unchanged.
  const runId = randomBytes(4).toString('hex');
  const local = (branch: string) => `${branch}-run-${runId}`;
  const settings = { repoPath, baseBranch: config.BASE_BRANCH, provider, token: config.VCS_TOKEN, author: { name: config.COMMIT_AUTHOR_NAME, email: config.COMMIT_AUTHOR_EMAIL } };
  const workspace = new GitWorkspace(settings, runner);
  const host = { provider, baseBranch: config.BASE_BRANCH, timeoutMs: 120_000, token: config.VCS_TOKEN, orgUrl: config.VCS_ORG_URL, project: config.VCS_PROJECT, repository: config.VCS_REPOSITORY };
  const opener = createPullRequestOpener(host, runner);
  const finder = createOpenPullRequestFinder(host, runner);
  const git = (args: string[], cwd: string) => runOrThrow(runner, 'git', args, { cwd, env: gitAuthEnv(settings, process.env), timeoutMs: 120_000 });
  return {
    findOpenPullRequest: (branch) => finder({ workspacePath: repoPath, branchName: branch }),
    remoteBranchExists: async (branch) => (await git(['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], repoPath)).stdout.trim() !== '',
    create: (worktree, branch) => workspace.create(worktree, local(branch)),
    changedFiles: async (worktree) => {
      const status = await git(['status', '--porcelain', '--untracked-files=all'], worktree);
      return status.stdout.split('\n').filter((line) => line.trim() !== '').map((line) => line.slice(3));
    },
    commit: (worktree, message) => workspace.commitAll(worktree, message),
    push: async (worktree, branch) => {
      await git(['push', 'origin', `${local(branch)}:refs/heads/${branch}`], worktree);
    },
    openPullRequest: opener,
    remove: (worktree) => workspace.remove(worktree),
    deleteLocalBranch: async (branch) => {
      await git(['branch', '-D', local(branch)], repoPath);
    },
  };
}

/** Same changes, same branch name, so a second run for the same proposal finds the first one instead of adding one. */
export function proposalBranch(proposal: Proposal): string {
  const hash = createHash('sha256').update(JSON.stringify(proposal.changes)).digest('hex').slice(0, 8);
  return `${PROPOSAL_PREFIX}${hash}`;
}

/**
 * The proposal's branch is on the remote with no open pull request: a person closed it, or opening the pull request
 * failed after the push. Nothing stored tells the two apart, so the message names both; the command gives the delete command as the Fix.
 */
export class LeftoverBranchError extends Error {
  constructor(readonly branch: string) {
    super(`branch ${branch} is already on the remote with no open pull request (a person closed it, or opening the pull request failed after the push), and the factory never overwrites it`);
    this.name = 'LeftoverBranchError';
  }
}

/** The caller's last check before the push said no (a ticket or scan started, or the gateway is stopping); nothing was pushed. */
export class ProposalStoppedError extends Error {
  constructor() {
    super('stopped before the push: a ticket or scan started, or the gateway is shutting down');
    this.name = 'ProposalStoppedError';
  }
}

export type ProposalPrResult = { status: 'opened'; pullRequest: string; cleanupWarning?: string } | { status: 'already_proposed'; pullRequest: string };

/** The factory.json proposal of ADR 0135: one or more bounded changes from the rule table. */
export interface DefinitionProposalInput {
  kind?: 'definition';
  relativeFile: string;
  proposal: Proposal;
  title: string;
  body: string;
}

/** Persona folders as the gateway would load them; inside the repository they are taken from the worktree. */
export interface PersonaFolders {
  defaultsDir: string;
  projectDir?: string | undefined;
}

/** One fixed lesson line added to one persona file (ADR 0147, step 4). */
export interface PersonaProposalInput {
  kind: 'persona';
  relativeFile: string;
  branch: string;
  lessonId: string;
  /** The SHA-256 of the bytes the proposal was built on; a base copy with other bytes is refused. */
  baseSha256: string;
  /** The persona folders to check, for a given worktree. */
  foldersIn: (worktree: string) => PersonaFolders;
  /** The golden replay's outcomes, one line per ticket, against the given folders; compared before and after the change. */
  goldenOutcomes: (folders: PersonaFolders) => Promise<string[]>;
  /** The withdrawal and cool-down checks asked again of the worktree, which holds the base branch as just fetched; a reason refuses. */
  historyProblem?: (worktree: string) => Promise<string | undefined>;
  /** Asked just before the push; false stops the run with ProposalStoppedError and nothing is pushed. */
  beforePush?: () => boolean;
  /** Asked just before the push too, of the remote: another proposal for the same persona there refuses this one. */
  beforePushProblem?: () => Promise<string | undefined>;
  title: string;
  /** The body, written once the golden replay has run, so it can say what the replay saw. */
  body: (golden: readonly string[]) => string;
}

/**
 * Applies the change to the file as it is on the base branch, refuses anything that is not valid or that touches
 * another file, then commits, pushes and opens a pull request. Never merges and never force-pushes: an open pull
 * request for the same branch is reported as already proposed, and a leftover remote branch is refused, because a
 * reviewer may have pushed to it. The worktree and the local branch are always removed.
 */
/** One workflow field in factory.json, from a fixed rule, that only adds care (ADR 0147, step 5). */
export interface WorkflowProposalInput {
  kind: 'workflow';
  relativeFile: string;
  branch: string;
  field: string;
  to: number | boolean;
  /** The SHA-256 of the definition bytes the proposal was built on; a base copy with other bytes is refused. */
  baseSha256: string;
  /** The cool-down asked again of the worktree, which holds the base branch as just fetched; a reason refuses. */
  historyProblem?: (worktree: string) => Promise<string | undefined>;
  /** Asked just before the push; false stops the run with ProposalStoppedError and nothing is pushed. */
  beforePush?: () => boolean;
  /** Asked just before the push too, of the remote: another factory.json proposal there refuses this one. */
  beforePushProblem?: () => Promise<string | undefined>;
  /** The field's value in effect on the verified base copy, with its fallbacks; a number `to` must be greater. */
  effectiveBefore?: (base: FactoryDefinition) => number | undefined;
  title: string;
  body: string;
}

export async function openProposalPr(input: DefinitionProposalInput | PersonaProposalInput | WorkflowProposalInput, vcs: ProposalVcs): Promise<ProposalPrResult> {
  const branch = input.kind === 'persona' || input.kind === 'workflow' ? input.branch : proposalBranch(input.proposal);
  const existing = await vcs.findOpenPullRequest(branch);
  if (existing !== undefined) return { status: 'already_proposed', pullRequest: existing };
  if (await vcs.remoteBranchExists(branch)) throw new LeftoverBranchError(branch);
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-proposal-'));
  fs.rmSync(worktree, { recursive: true, force: true });
  let opened: { status: 'opened'; pullRequest: string } | undefined;
  let failure: unknown;
  try {
    await vcs.create(worktree, branch);
    let golden: string[] = [];
    if (input.kind === 'persona') golden = await applyLesson(worktree, input);
    else if (input.kind === 'workflow') await applyWorkflowChange(worktree, input);
    else applyDefinitionChanges(worktree, input);
    const changed = await vcs.changedFiles(worktree);
    if (changed.some((name) => name !== input.relativeFile)) throw new Error(`refused: the change touches files other than ${input.relativeFile}: ${changed.join(', ')}`);
    if (!(await vcs.commit(worktree, input.title))) throw new Error(`${input.relativeFile} on the base branch already has ${input.kind === 'persona' ? 'this lesson' : 'these values'}; nothing to propose`);
    if ((input.kind === 'persona' || input.kind === 'workflow') && input.beforePush?.() === false) throw new ProposalStoppedError();
    const late = input.kind === 'workflow' || input.kind === 'persona' ? await input.beforePushProblem?.() : undefined;
    if (late !== undefined) throw new Error(`refused: ${late}`);
    await vcs.push(worktree, branch);
    const body = input.kind === 'persona' ? input.body(golden) : input.body;
    opened = { status: 'opened', pullRequest: await vcs.openPullRequest({ workspacePath: worktree, branchName: branch, title: input.title, body }) };
  } catch (error) {
    failure = error;
  }
  let cleanup: string | undefined;
  try {
    await vcs.remove(worktree);
  } catch (error) {
    cleanup = error instanceof Error ? (error.message.split('\n')[0] ?? '') : 'unknown error';
  }
  // The branch is on the remote now (or was never pushed); a local copy would only pile up.
  await vcs.deleteLocalBranch(branch).catch(() => undefined);
  if (failure !== undefined || opened === undefined) throw failure ?? new Error(`the worktree could not be removed: ${cleanup ?? ''}`);
  // An opened pull request is never lost to a failed clean-up: the caller reports the folder left behind as a warning.
  return cleanup === undefined ? opened : { ...opened, cleanupWarning: `the pull request opened, but its temporary worktree ${worktree} could not be removed (${cleanup}); remove it by hand` };
}

/**
 * The base copy must be the bytes the proposal was built on and still out of its cool-down; the result must pass the
 * schema, and every changed field must be on the allow-list and move towards more care.
 */
async function applyWorkflowChange(worktree: string, input: WorkflowProposalInput): Promise<void> {
  const file = path.join(worktree, input.relativeFile);
  if (!fs.existsSync(file)) throw new Error(`${input.relativeFile} is not on the base branch; run the report again`);
  const bytes = fs.readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== input.baseSha256) throw new Error(`${input.relativeFile} on the base branch is not the file this proposal was built on (SHA-256 ${sha256}, not ${input.baseSha256}); run the report again`);
  const history = await input.historyProblem?.(worktree);
  if (history !== undefined) throw new Error(`refused: ${history}`);
  const current = parseDefinition(bytes.toString('utf8'));
  if (!current.ok) throw new Error(`${input.relativeFile} on the base branch is not a valid definition: ${current.problems.join('; ')}`);
  const checked = parseDefinition(JSON.stringify(withField(current.definition, input.field, input.to)));
  if (!checked.ok) throw new Error(`the proposed definition is not valid: ${checked.problems.join('; ')}`);
  const problems = workflowChangeProblems(current.definition, checked.definition);
  if (problems.length > 0) throw new Error(`refused: ${problems.join('; ')}`);
  // A field left unset falls back to other settings, so the allow-list alone cannot see a shortening; the value in effect must be lower.
  if (typeof input.to === 'number' && input.effectiveBefore !== undefined) {
    const before = input.effectiveBefore(current.definition);
    if (before === undefined || input.to <= before) throw new Error(`refused: ${input.field} is ${before === undefined ? 'not readable' : String(before)} on the base branch with its fallbacks, and ${input.to} would not be longer`);
  }
  fs.writeFileSync(file, `${JSON.stringify(checked.definition, null, 2)}\n`);
}

function applyDefinitionChanges(worktree: string, input: DefinitionProposalInput): void {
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
}

/**
 * The base copy must be the bytes the proposal was built on. The line comes from the fixed table only (addLesson), the
 * folders must still load as the gateway loads them, and the golden replay must see the same outcomes before and after.
 */
async function applyLesson(worktree: string, input: PersonaProposalInput): Promise<string[]> {
  const file = path.join(worktree, input.relativeFile);
  if (!fs.existsSync(file)) throw new Error(`${input.relativeFile} is not on the base branch; run the report again`);
  const bytes = fs.readFileSync(file);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (sha256 !== input.baseSha256) throw new Error(`${input.relativeFile} on the base branch is not the file this proposal was built on (SHA-256 ${sha256}, not ${input.baseSha256}); run the report again`);
  const history = await input.historyProblem?.(worktree);
  if (history !== undefined) throw new Error(`refused: ${history}`);
  const folders = input.foldersIn(worktree);
  const fallback = path.join(folders.defaultsDir, path.basename(input.relativeFile));
  const isProjectCopy = folders.projectDir !== undefined && path.resolve(path.dirname(file)) === path.resolve(folders.projectDir);
  const base = isProjectCopy && fs.existsSync(fallback) ? parsePersona(fs.readFileSync(fallback, 'utf8'), fallback) : undefined;
  const built = addLesson({ source: bytes.toString('utf8'), file: input.relativeFile, lessonId: input.lessonId, ...(base === undefined ? {} : { base }) });
  if (!built.ok) throw new Error(`refused: ${built.advice}`);
  const before = await input.goldenOutcomes(folders);
  fs.writeFileSync(file, built.source);
  const problem = checkPersonaFolders(folders);
  if (problem !== undefined) throw new Error(`refused: the persona folders would not load: ${problem}`);
  const after = await input.goldenOutcomes(folders);
  const moved = after.filter((line, index) => line !== before[index]);
  if (moved.length > 0 || after.length !== before.length) throw new Error(`refused: the golden replay gave other outcomes with the new line: ${moved.join('; ')}`);
  return after;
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
