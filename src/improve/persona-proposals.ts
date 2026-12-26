import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { faultForCode } from '../fault/taxonomy';
import { runOrThrow, type CommandRunner } from '../lib/run-command';
import { parsePersona } from '../personas/loader';
import type { FailedJob } from './evidence';
import { activationOf, holdsHash, personaTarget, type InstructionLoad } from './instruction-loads';
import { addLesson, lessonLine, PERSONA_LESSONS, type PersonaLesson } from './persona-lessons';
import { groupFailures, MIN_REPEATS, type EvidenceRun } from './propose';

/** No new proposal for a persona file within this many days of its last change landing on the base branch (ADR 0147, item 3). */
export const PROPOSAL_COOLDOWN_DAYS = 14;
const DAY_MS = 86_400_000;

/** The branch a persona proposal would use; one prefix per persona, so one open proposal per target can be found (ADR 0147, item 3). */
export const personaBranchPrefix = (personaId: string) => `factory-improve/persona-${personaId}/`;
export const personaBranch = (lesson: PersonaLesson) => `${personaBranchPrefix(lesson.persona)}${lesson.id}`;

/** Read-only git questions the dry run asks; tests pass a fake. Nothing here writes, fetches or pushes. */
export interface PersonaGit {
  /** The top folder of the git repository holding `dir`, or undefined when it is in none. */
  repositoryOf(dir: string): Promise<string | undefined>;
  /** When the file's last change landed on the base branch: the first-parent commit date, or undefined when it never did. */
  landedAt(repo: string, file: string): Promise<string | undefined>;
  /** True when any first-parent commit on the base branch added or removed the lesson's `[id]` in the file. */
  triedBefore(repo: string, file: string, lessonId: string): Promise<boolean>;
  /** Remote branch names under the prefix. */
  remoteBranches(repo: string, prefix: string): Promise<string[]>;
  /** The open pull request from the branch, `none`, or `unknown` when no code host can be asked. */
  openPullRequest(repo: string, branch: string): Promise<string | 'none' | 'unknown'>;
}

export type PersonaProposalStatus =
  | 'would-propose'
  | 'no-personas'
  | 'no-file'
  | 'outside-repository'
  | 'already-present'
  | 'tried-before'
  | 'already-proposed'
  | 'declined'
  | 'on-remote'
  | 'cooling-down'
  | 'not-active'
  | 'too-few-tickets'
  | 'refused';

/** One lesson the dry run looked at. Every field is a factory-made value: ids, codes and their fixed meaning, dates, counts, paths. */
export interface PersonaProposal {
  lessonId: string;
  persona: string;
  code: string;
  meaning: string;
  /** The exact line from the fixed table. */
  line: string;
  /** False until a person approves the wording in the table; step 4 refuses to open a pull request for it. */
  approved: boolean;
  status: PersonaProposalStatus;
  /** Why, in plain words, built only from the values above. */
  detail: string;
  file?: string;
  /** When runs start to count: the later of the recorded activation and the date the file last landed on the base branch. */
  countsFrom?: string;
  tickets?: number;
  runs?: EvidenceRun[];
  /** On `would-propose` only: the SHA-256 of the bytes the proposal was built on, so step 4 can refuse a base copy that moved. */
  sha256?: string;
}

export interface PersonaDryRunInput {
  jobs: readonly FailedJob[];
  /** The instruction_loads rows, oldest first; undefined when the table is not there. */
  loads: readonly InstructionLoad[] | undefined;
  now: Date;
  /** PERSONAS_DIR and PERSONAS_PROJECT_DIR, resolved. */
  personasDir?: string | undefined;
  projectDir?: string | undefined;
  /** The definition file, whose repository a proposal must be in; undefined when none was found. */
  definitionFile?: string | undefined;
}

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const later = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(a) >= Date.parse(b) ? a : b);

/** The project copy when there is one, else the default; never a new project copy (ADR 0147, item 2). */
function resolveFile(lesson: PersonaLesson, input: PersonaDryRunInput): string | undefined {
  const project = input.projectDir === undefined ? undefined : path.join(input.projectDir, `${lesson.persona}.md`);
  if (project !== undefined && fs.existsSync(project)) return project;
  const fallback = input.personasDir === undefined ? undefined : path.join(input.personasDir, `${lesson.persona}.md`);
  return fallback !== undefined && fs.existsSync(fallback) ? fallback : undefined;
}

function isInside(repo: string, file: string): boolean {
  const relative = path.relative(fs.realpathSync(repo), fs.realpathSync(file));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** The default persona, for the narrowing check of a project copy; undefined when it is the default itself or unreadable. */
function defaultPersona(lesson: PersonaLesson, file: string, input: PersonaDryRunInput) {
  const fallback = input.personasDir === undefined ? undefined : path.join(input.personasDir, `${lesson.persona}.md`);
  if (fallback === undefined || fallback === file || !fs.existsSync(fallback)) return undefined;
  try {
    return parsePersona(fs.readFileSync(fallback, 'utf8'), fallback);
  } catch {
    return undefined;
  }
}

/**
 * The dry run of ADR 0147 step 3b: for each lesson whose fault code repeated on MIN_REPEATS tickets in the window, says
 * whether the factory would propose it, and why not when it would not. Only runs the fixed rules classified count: the
 * model's labels are never passed in. It reads files and asks git, and never writes, fetches or pushes.
 */
export async function personaDryRun(input: PersonaDryRunInput, git: PersonaGit): Promise<PersonaProposal[]> {
  const repeated = groupFailures(input.jobs).filter((group) => group.tickets >= MIN_REPEATS);
  const candidates = PERSONA_LESSONS.filter((lesson) => repeated.some((group) => group.code === lesson.code));
  const definitionRepo = input.definitionFile === undefined ? undefined : await git.repositoryOf(path.dirname(input.definitionFile));
  const results: PersonaProposal[] = [];
  for (const lesson of candidates) {
    const base = { lessonId: lesson.id, persona: lesson.persona, code: lesson.code, meaning: faultForCode(lesson.code)?.action ?? '', line: lessonLine(lesson), approved: lesson.approved };
    const result = (status: PersonaProposalStatus, detail: string, extra: Partial<PersonaProposal> = {}): PersonaProposal => ({ ...base, status, detail, ...extra });
    if (input.personasDir === undefined) {
      results.push(result('no-personas', 'PERSONAS_DIR is unset, so the gateway loads no persona file to add the line to'));
      continue;
    }
    const file = resolveFile(lesson, input);
    if (file === undefined) {
      results.push(result('no-file', `no ${lesson.persona}.md in PERSONAS_PROJECT_DIR or PERSONAS_DIR; the factory never makes a project copy`));
      continue;
    }
    const fileRepo = await git.repositoryOf(path.dirname(fs.realpathSync(file)));
    if (definitionRepo === undefined || fileRepo === undefined || fs.realpathSync(definitionRepo) !== fs.realpathSync(fileRepo) || !isInside(definitionRepo, file)) {
      results.push(result('outside-repository', `${file} is not in the same git repository as the definition file, so no pull request can carry it; add the line by hand if you want it`, { file }));
      continue;
    }
    const relative = path.relative(fs.realpathSync(definitionRepo), fs.realpathSync(file));
    const bytes = fs.readFileSync(file);
    const built = addLesson({ source: bytes.toString('utf8'), file, lessonId: lesson.id, base: defaultPersona(lesson, file, input) });
    if (!built.ok && built.refusal === 'duplicate') {
      results.push(result('already-present', `${relative} already holds this lesson`, { file: relative }));
      continue;
    }
    if (await git.triedBefore(definitionRepo, relative, lesson.id)) {
      results.push(result('tried-before', `this lesson was in ${relative} on the base branch before and was taken out, so it is not proposed again`, { file: relative }));
      continue;
    }
    const branch = personaBranch(lesson);
    const onRemote = (await git.remoteBranches(definitionRepo, personaBranchPrefix(lesson.persona))).filter((name) => name.startsWith(personaBranchPrefix(lesson.persona)));
    if (onRemote.length > 0) {
      const open = onRemote.includes(branch) ? await git.openPullRequest(definitionRepo, branch) : 'unknown';
      if (open !== 'none' && open !== 'unknown') results.push(result('already-proposed', `already waiting for review in pull request ${open}`, { file: relative }));
      else if (open === 'none') results.push(result('declined', `branch ${branch} is on the remote with no open pull request: a person closed it, or opening the pull request failed after the push; to allow it again, delete the branch: git push origin --delete ${branch}`, { file: relative }));
      else results.push(result('on-remote', `a proposal branch for ${lesson.persona} is on the remote (${onRemote.join(', ')}); it is waiting for review, was closed, or its pull request failed to open after the push, and only one proposal per persona file is open at a time`, { file: relative }));
      continue;
    }
    const landed = await git.landedAt(definitionRepo, relative);
    if (landed !== undefined && input.now.getTime() - Date.parse(landed) < PROPOSAL_COOLDOWN_DAYS * DAY_MS) {
      results.push(result('cooling-down', `${relative} last changed on the base branch at ${landed}; no new proposal for it until ${PROPOSAL_COOLDOWN_DAYS} days after that`, { file: relative }));
      continue;
    }
    const activation = activationOf(input.loads ?? [], personaTarget(lesson.persona), holdsHash(sha256Of(bytes)));
    if (!activation.active) {
      results.push(result('not-active', `the gateway has not recorded loading ${relative} as it is now (instruction_loads, written at start when IMPROVE_PROPOSE_TARGETS is set), so no run counts yet`, { file: relative }));
      continue;
    }
    // The later of the two only ever moves the start later: a start the table could not see cannot make runs count early.
    const countsFrom = later(activation.since, landed) ?? activation.since;
    const group = groupFailures(input.jobs.filter((job) => Date.parse(job.createdAt) > Date.parse(countsFrom))).find((candidate) => candidate.code === lesson.code);
    const tickets = group?.tickets ?? 0;
    if (tickets < MIN_REPEATS) {
      results.push(result('too-few-tickets', `${lesson.code} hit ${tickets} different ${tickets === 1 ? 'ticket' : 'tickets'} after ${countsFrom}; it needs ${MIN_REPEATS}`, { file: relative, countsFrom, tickets }));
      continue;
    }
    if (!built.ok) {
      results.push(result('refused', built.advice, { file: relative, countsFrom, tickets }));
      continue;
    }
    results.push(result('would-propose', `would add the line to ${relative} on branch ${branch}`, { file: relative, countsFrom, tickets, runs: group?.runs ?? [], sha256: sha256Of(bytes) }));
  }
  return results;
}

/**
 * The withdrawal and cool-down rules again, asked of the base as the pull request will see it (the proposal's worktree,
 * just fetched), so a lesson a person took out since the last fetch is not put back. A reason, or undefined when clear.
 */
export async function publishHistoryProblem(git: Pick<PersonaGit, 'landedAt' | 'triedBefore'>, worktree: string, relativeFile: string, lessonId: string, now: Date): Promise<string | undefined> {
  if (await git.triedBefore(worktree, relativeFile, lessonId)) return `lesson ${lessonId} was in ${relativeFile} on the base branch before and was taken out, so it is not proposed again`;
  const landed = await git.landedAt(worktree, relativeFile);
  if (landed !== undefined && now.getTime() - Date.parse(landed) < PROPOSAL_COOLDOWN_DAYS * DAY_MS) return `${relativeFile} last changed on the base branch at ${landed}; no new proposal for it until ${PROPOSAL_COOLDOWN_DAYS} days after that`;
  return undefined;
}

/**
 * The dry run's git questions, asked with plain read commands against `baseRef` (such as `origin/main`, as last
 * fetched; the dry run never fetches). `findOpen` asks the code host, when one is set, whether a branch has an open
 * pull request; without it a branch on the remote is reported as waiting, closed or failed to open.
 */
export function gitPersonaQuestions(runner: CommandRunner, baseRef: string, findOpen?: (repo: string, branch: string) => Promise<string | undefined>): PersonaGit {
  const git = async (args: string[], cwd: string) => (await runOrThrow(runner, 'git', args, { cwd, timeoutMs: 30_000 })).stdout;
  return {
    repositoryOf: async (dir) => {
      try {
        return (await git(['rev-parse', '--show-toplevel'], dir)).trim() || undefined;
      } catch {
        return undefined;
      }
    },
    landedAt: async (repo, file) => {
      // Git versions write UTC as `Z` or `+00:00`, so the date is given back in one form.
      const date = (await git(['log', '--first-parent', '-1', '--format=%cI', baseRef, '--', file], repo)).trim();
      return date === '' ? undefined : new Date(date).toISOString();
    },
    // `-m` with --first-parent diffs a merge against its first parent, so a lesson that landed in a merge is found; it is the spelling of --diff-merges=first-parent that git before 2.31 also knows.
    triedBefore: async (repo, file, lessonId) => (await git(['log', '--first-parent', '-m', '--format=%H', '-S', `[${lessonId}]`, baseRef, '--', file], repo)).trim() !== '',
    remoteBranches: async (repo, prefix) =>
      (await git(['ls-remote', '--heads', 'origin', `refs/heads/${prefix}*`], repo))
        .split('\n')
        .map((line) => line.split('\t')[1]?.replace(/^refs\/heads\//, '') ?? '')
        .filter((name) => name !== ''),
    openPullRequest: async (repo, branch) => {
      if (findOpen === undefined) return 'unknown';
      try {
        return (await findOpen(repo, branch)) ?? 'none';
      } catch {
        return 'unknown';
      }
    },
  };
}
