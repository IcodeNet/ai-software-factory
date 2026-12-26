import fs from 'node:fs';
import path from 'node:path';
import type { FactoryDefinition } from '../definition/schema';
import { faultForCode } from '../fault/taxonomy';
import type { FailedJob } from './evidence';
import { activationOf, DEFINITION_TARGET, holdsHash, holdsMarker, personaTarget, type InstructionLoad } from './instruction-loads';
import { loadedPersonaFile } from '../personas/loader';
import { lessonIdsIn, PERSONA_LESSONS } from './persona-lessons';
import { PROPOSAL_COOLDOWN_DAYS, type PersonaGit } from './persona-proposals';
import { groupFailures, MIN_REPEATS, type EvidenceRun } from './propose';

const DAY_MS = 86_400_000;
/** The plan gate's expiry when nothing sets it: GATE_EXPIRY_HOURS's default in env.ts. */
const DEFAULT_GATE_EXPIRY_HOURS = 72;
/** The schema's upper limit for `workflows.ticketToPr.plan.gate.expiryHours`: a week. */
export const MAX_GATE_EXPIRY_HOURS = 168;
export const EXPIRY_FIELD = 'workflows.ticketToPr.plan.gate.expiryHours';
export const PLAN_ENABLED_FIELD = 'workflows.ticketToPr.plan.enabled';

/** Workflow proposal branches; one open at a time for factory.json (ADR 0147, item 3). */
export const WORKFLOW_BRANCH_PREFIX = 'factory-improve/workflow-';

/**
 * The only workflow fields a proposal may change, and the only way each may move: towards more care. A changed field
 * not listed, or one that moves the other way, refuses the whole change (ADR 0147, item 2).
 */
const ALLOWED: Record<string, (before: unknown, after: unknown) => boolean> = {
  [EXPIRY_FIELD]: (before, after) => typeof after === 'number' && after <= MAX_GATE_EXPIRY_HOURS && (before === undefined || (typeof before === 'number' && after > before)),
  [PLAN_ENABLED_FIELD]: (before, after) => after === true && (before === undefined || before === false),
};

/** Every leaf path whose value differs, as dotted names; arrays count as one leaf. */
function changedLeaves(before: unknown, after: unknown, prefix = ''): string[] {
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  if (isObject(before) || isObject(after)) {
    const left = isObject(before) ? before : {};
    const right = isObject(after) ? after : {};
    return [...new Set([...Object.keys(left), ...Object.keys(right)])].sort().flatMap((key) => changedLeaves(left[key], right[key], prefix === '' ? key : `${prefix}.${key}`));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [prefix];
}

export function fieldValue(value: unknown, field: string): unknown {
  return field.split('.').reduce<unknown>((current, key) => (typeof current === 'object' && current !== null && !Array.isArray(current) ? (current as Record<string, unknown>)[key] : undefined), value);
}

/** Why the proposed definition may not replace the base one; empty when every change is on the allow-list and adds care. */
export function workflowChangeProblems(before: FactoryDefinition, after: FactoryDefinition): string[] {
  const changed = changedLeaves(before, after);
  if (changed.length === 0) return ['nothing would change'];
  return changed.flatMap((field) => {
    const allowed = Object.hasOwn(ALLOWED, field) ? ALLOWED[field] : undefined;
    if (allowed === undefined) return [`${field} is not a field a workflow proposal may change`];
    return allowed(fieldValue(before, field), fieldValue(after, field)) ? [] : [`${field} may only move towards more care (a longer time for a person, or a stage switched on)`];
  });
}

/** Sets one dotted field, making each section it passes through; the input is not changed. */
export function withField(definition: FactoryDefinition, field: string, value: number | boolean): FactoryDefinition {
  const keys = field.split('.');
  const set = (node: unknown, index: number): unknown => {
    const current = typeof node === 'object' && node !== null && !Array.isArray(node) ? (node as Record<string, unknown>) : {};
    const key = keys[index] ?? '';
    return { ...current, [key]: index === keys.length - 1 ? value : set(current[key], index + 1) };
  };
  return set(definition, 0) as FactoryDefinition;
}

/** One fixed workflow rule (ADR 0147, item 2): the fault codes that trigger it and the one field it may change. */
export interface WorkflowRule {
  id: 'W1' | 'W2';
  codes: readonly string[];
  field: string;
}

export const WORKFLOW_RULES: readonly WorkflowRule[] = [
  { id: 'W1', codes: ['REVIEW_REJECTED', 'NO_PROGRESS'], field: PLAN_ENABLED_FIELD },
  { id: 'W2', codes: ['GATE_EXPIRED'], field: EXPIRY_FIELD },
];

export type WorkflowProposalStatus = 'would-propose' | 'no-definition' | 'outside-repository' | 'plan-off' | 'plan-on' | 'no-lesson' | 'lesson-not-active' | 'at-limit' | 'already-proposed' | 'declined' | 'on-remote' | 'cooling-down' | 'not-active' | 'too-few-tickets';

/** One rule the dry run looked at. Every field is a factory-made value. */
export interface WorkflowProposal {
  rule: WorkflowRule['id'];
  code: string;
  meaning: string;
  field: string;
  status: WorkflowProposalStatus;
  detail: string;
  /** W2: the expiry in effect now. */
  from?: number;
  /** W2: where `from` comes from; only `section` is read the same way by every reader of the file. */
  fromSource?: GateExpirySource;
  /** W2: the new expiry in hours; W1: true, the plan stage switched on. */
  to?: number | boolean;
  /** W1: the persona lesson that had to be active first, and the persona file it is in. */
  lesson?: { id: string; file: string };
  /** When the gateway first ran with factory.json as it is now, and (W1) with the lesson; the publisher recomputes the window from these and the fetched base. */
  activeSince?: { definition: string; lesson?: string };
  file?: string;
  countsFrom?: string;
  tickets?: number;
  runs?: EvidenceRun[];
  /** On `would-propose` only: the SHA-256 of the definition bytes the change was built on. */
  sha256?: string;
}

export interface WorkflowDryRunInput {
  jobs: readonly FailedJob[];
  loads: readonly InstructionLoad[] | undefined;
  now: Date;
  definitionFile?: string | undefined;
  definition?: FactoryDefinition | undefined;
  /** The SHA-256 of the bytes `definition` was parsed from (loadDefinition), so the hash and the values come from one read. */
  definitionSha256?: string | undefined;
  /** GATE_EXPIRY_HOURS as the shell or `.env` set it, raw; it wins over `limits.gateExpiryHours` in the definition. */
  gateExpiryHours?: string | undefined;
  /** The persona folders as the gateway loads them, for W1's lesson-first rule. */
  personasDir?: string | undefined;
  projectDir?: string | undefined;
}

export const workflowBranch = (rule: WorkflowRule, to: number | boolean) => `${WORKFLOW_BRANCH_PREFIX}${rule.id.toLowerCase()}-${typeof to === 'number' ? String(to) : 'plan-on'}`;

/** What the plan gate's expiry is now: the section, else GATE_EXPIRY_HOURS (shell or `.env`, then the definition), else 72. */
export function currentGateExpiry(definition: FactoryDefinition | undefined, raw: string | undefined): number | undefined {
  return gateExpiryInEffect(definition, raw)?.hours;
}

/** Where the plan gate's expiry in effect comes from: the plan section, GATE_EXPIRY_HOURS, limits.gateExpiryHours, or the default. */
export type GateExpirySource = 'section' | 'GATE_EXPIRY_HOURS' | 'limits.gateExpiryHours' | 'default';

/** The plan gate's expiry in effect and where it comes from; undefined when GATE_EXPIRY_HOURS is set but not a whole number of hours. */
export function gateExpiryInEffect(definition: FactoryDefinition | undefined, raw: string | undefined): { hours: number; source: GateExpirySource } | undefined {
  const section = definition?.workflows?.ticketToPr?.plan?.gate?.expiryHours;
  if (section !== undefined) return { hours: section, source: 'section' };
  if (raw !== undefined && raw.trim() !== '') {
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? { hours: value, source: 'GATE_EXPIRY_HOURS' } : undefined;
  }
  const limit = definition?.limits?.gateExpiryHours;
  return limit === undefined ? { hours: DEFAULT_GATE_EXPIRY_HOURS, source: 'default' } : { hours: limit, source: 'limits.gateExpiryHours' };
}

/** The starting value in plain words for the report and the pull request body, never implying the field held it when it did not. */
export function describeGateExpirySource(hours: number, source: GateExpirySource): string {
  if (source === 'section') return `${hours} hours, set in the plan section of the file`;
  if (source === 'GATE_EXPIRY_HOURS') return `not set in the plan section; ${hours} hours in effect from GATE_EXPIRY_HOURS`;
  if (source === 'limits.gateExpiryHours') return `not set in the plan section; ${hours} hours in effect from limits.gateExpiryHours in the file`;
  return `not set in the file; ${hours} hours in effect, the default`;
}

const later = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(a) >= Date.parse(b) ? a : b);

/** The persona file the gateway loads for a persona: the project copy when there is one, else the default. */
function personaFile(personaId: string, input: WorkflowDryRunInput): string | undefined {
  return loadedPersonaFile(personaId, { defaultsDir: input.personasDir, projectDir: input.projectDir });
}

const stop = (proposal: WorkflowProposal): Own => ({ stop: proposal });
type Result = (status: WorkflowProposalStatus, detail: string, extra?: Partial<WorkflowProposal>) => WorkflowProposal;
/** A rule's own part either stops with a status or gives the change and, for W1, when its lesson became active. */
type Own = { stop: WorkflowProposal } | { change: Pick<WorkflowProposal, 'from' | 'fromSource' | 'to' | 'lesson'>; lessonSince?: string };

/** W2's own part: the plan stage must be on, and the expiry below a week. */
function expiryChange(input: WorkflowDryRunInput, definition: FactoryDefinition, relative: string, result: Result): Own {
  if (definition.workflows?.ticketToPr?.plan?.enabled !== true) return stop(result('plan-off', `the plan stage is off in ${relative}, so no plan gate can expire; nothing to change`, { file: relative }));
  const inEffect = gateExpiryInEffect(definition, input.gateExpiryHours);
  if (inEffect === undefined) return stop(result('at-limit', 'GATE_EXPIRY_HOURS in the shell or the settings file is not a whole number of hours, so the factory cannot tell the expiry it would raise', { file: relative }));
  const to = Math.min(inEffect.hours * 2, MAX_GATE_EXPIRY_HOURS);
  if (to <= inEffect.hours) return stop(result('at-limit', `the plan gate already waits ${inEffect.hours} hours, the most allowed (${MAX_GATE_EXPIRY_HOURS}, a week)`, { file: relative, from: inEffect.hours, fromSource: inEffect.source }));
  return { change: { from: inEffect.hours, fromSource: inEffect.source, to } };
}

/**
 * W1's own part: the plan stage must be off, and the persona lesson for the same code must be in the file the gateway
 * loads and active there (lesson first, ADR 0147 item 2). Gives the lesson and when it became active.
 */
function planChange(input: WorkflowDryRunInput, definition: FactoryDefinition, code: string, repo: string, relative: string, result: Result): Own {
  if (definition.workflows?.ticketToPr?.plan?.enabled === true) return stop(result('plan-on', `the plan stage is already on in ${relative}; nothing to change`, { file: relative }));
  const lesson = PERSONA_LESSONS.find((candidate) => candidate.code === code);
  if (lesson === undefined) return stop(result('no-lesson', `no lesson in the fixed table is for ${code}, so the cheaper fix cannot be tried first`, { file: relative }));
  const file = personaFile(lesson.persona, input);
  const lessonFile = file === undefined ? undefined : path.relative(fs.realpathSync(repo), fs.realpathSync(file));
  if (file === undefined || lessonFile === undefined || lessonFile.startsWith('..') || path.isAbsolute(lessonFile)) return stop(result('no-lesson', `lesson ${lesson.id} must be in the ${lesson.persona} persona file of this repository first; the plan stage is proposed only after the cheaper fix was tried`, { file: relative }));
  if (!lessonIdsIn(fs.readFileSync(file, 'utf8')).includes(lesson.id)) return stop(result('no-lesson', `lesson ${lesson.id} is not in ${lessonFile} yet; the plan stage is proposed only after the cheaper fix was tried`, { file: relative, lesson: { id: lesson.id, file: lessonFile } }));
  const activation = activationOf(input.loads ?? [], personaTarget(lesson.persona), holdsMarker(lesson.id));
  if (!activation.active) return stop(result('lesson-not-active', `lesson ${lesson.id} is in ${lessonFile}, but the gateway has not recorded loading it yet (instruction_loads), so no run counts after it`, { file: relative, lesson: { id: lesson.id, file: lessonFile } }));
  return { change: { to: true, lesson: { id: lesson.id, file: lessonFile } }, lessonSince: activation.since };
}

/**
 * The workflow dry run (ADR 0147, step 5): for each rule whose fault code repeated on MIN_REPEATS tickets by the fixed
 * rules, says whether the factory would change factory.json, and why not when it would not. It reads files and asks
 * git, and never writes, fetches or pushes.
 */
export async function workflowDryRun(input: WorkflowDryRunInput, git: PersonaGit): Promise<WorkflowProposal[]> {
  const repeated = groupFailures(input.jobs).filter((group) => group.tickets >= MIN_REPEATS);
  const results: WorkflowProposal[] = [];
  const triggered = WORKFLOW_RULES.flatMap((rule) => rule.codes.filter((code) => repeated.some((group) => group.code === code)).map((code) => ({ rule, code })));
  for (const { rule, code } of triggered) {
    const base = { rule: rule.id, code, meaning: faultForCode(code)?.action ?? '', field: rule.field };
    const result: Result = (status, detail, extra = {}) => ({ ...base, status, detail, ...extra });
    if (input.definitionFile === undefined || input.definition === undefined || input.definitionSha256 === undefined || !fs.existsSync(input.definitionFile)) {
      results.push(result('no-definition', 'no valid factory.json was found, so there is no workflows section to change; set FACTORY_DEFINITION'));
      continue;
    }
    const repo = await git.repositoryOf(path.dirname(input.definitionFile));
    if (repo === undefined) {
      results.push(result('outside-repository', `${input.definitionFile} is not in a git repository, so no pull request can carry the change`));
      continue;
    }
    const relative = path.relative(fs.realpathSync(repo), fs.realpathSync(input.definitionFile));
    const own = rule.id === 'W1' ? planChange(input, input.definition, code, repo, relative, result) : expiryChange(input, input.definition, relative, result);
    if ('stop' in own) {
      results.push(own.stop);
      continue;
    }
    const lessonSince = own.lessonSince;
    const to = own.change.to ?? true;
    const keep = { file: relative, ...own.change };
    const branch = workflowBranch(rule, to);
    const onRemote = await git.remoteBranches(repo, 'factory-improve/');
    const others = onRemote.filter((name) => !name.startsWith('factory-improve/persona-'));
    if (others.length > 0) {
      const open = others.includes(branch) ? await git.openPullRequest(repo, branch) : 'unknown';
      if (open !== 'none' && open !== 'unknown') results.push(result('already-proposed', `already waiting for review in pull request ${open}`, keep));
      else if (open === 'none') results.push(result('declined', `branch ${branch} is on the remote with no open pull request: a person closed it, or opening the pull request failed after the push; to allow it again, delete the branch: git push origin --delete ${branch}`, keep));
      else results.push(result('on-remote', `a factory.json proposal branch is on the remote (${others.join(', ')}); it is waiting for review, was closed, or its pull request failed to open after the push, and only one factory.json proposal is open at a time`, keep));
      continue;
    }
    const landed = await git.landedAt(repo, relative);
    if (landed !== undefined && input.now.getTime() - Date.parse(landed) < PROPOSAL_COOLDOWN_DAYS * DAY_MS) {
      results.push(result('cooling-down', `${relative} last changed on the base branch at ${landed}; no new workflow proposal until ${PROPOSAL_COOLDOWN_DAYS} days after that`, keep));
      continue;
    }
    const sha256 = input.definitionSha256;
    const activation = activationOf(input.loads ?? [], DEFINITION_TARGET, holdsHash(sha256));
    if (!activation.active) {
      results.push(result('not-active', `the gateway has not recorded loading ${relative} as it is now (instruction_loads, written at start when IMPROVE_PROPOSE_TARGETS is set), so no run counts yet`, keep));
      continue;
    }
    // The latest of these only ever moves the start later (ADR 0147, steps 3b and 5): for W1 the lesson must have been in use the whole time.
    const lessonLanded = keep.lesson === undefined ? undefined : await git.landedAt(repo, keep.lesson.file);
    const countsFrom = [activation.since, landed, lessonSince, lessonLanded].reduce<string | undefined>((a, b) => later(a, b), undefined) ?? activation.since;
    const group = groupFailures(input.jobs.filter((job) => Date.parse(job.createdAt) > Date.parse(countsFrom))).find((candidate) => candidate.code === code);
    const tickets = group?.tickets ?? 0;
    if (tickets < MIN_REPEATS) {
      results.push(result('too-few-tickets', `${code} hit ${tickets} different ${tickets === 1 ? 'ticket' : 'tickets'} after ${countsFrom}; it needs ${MIN_REPEATS}${keep.lesson === undefined ? '' : `, so lesson ${keep.lesson.id} may be enough`}`, { ...keep, countsFrom, tickets }));
      continue;
    }
    const activeSince = { definition: activation.since, ...(lessonSince === undefined ? {} : { lesson: lessonSince }) };
    results.push(result('would-propose', `would ${describeWorkflowChange({ ...keep, rule: rule.id, field: rule.field })} in ${relative} on branch ${branch}`, { ...keep, countsFrom, tickets, runs: group?.runs ?? [], sha256, activeSince }));
  }
  return results;
}

/**
 * The counting window again, with the landing dates read from the base as the pull request will see it (the
 * worktree, just fetched). A reason when the cut-off moved or fewer than MIN_REPEATS tickets remain after it, so the
 * evidence in the pull request is always the evidence for the fetched base; undefined when it still holds.
 */
export async function windowProblem(git: Pick<PersonaGit, 'landedAt'>, worktree: string, item: WorkflowProposal, jobs: readonly FailedJob[]): Promise<string | undefined> {
  if (item.activeSince === undefined || item.countsFrom === undefined || item.file === undefined) return 'the proposal has no counting window; run the report again';
  const landed = await git.landedAt(worktree, item.file);
  const lessonLanded = item.lesson === undefined ? undefined : await git.landedAt(worktree, item.lesson.file);
  const countsFrom = [item.activeSince.definition, landed, item.activeSince.lesson, lessonLanded].reduce<string | undefined>((a, b) => later(a, b), undefined) ?? item.activeSince.definition;
  const tickets = groupFailures(jobs.filter((job) => Date.parse(job.createdAt) > Date.parse(countsFrom))).find((group) => group.code === item.code)?.tickets ?? 0;
  if (tickets < MIN_REPEATS) return `on the base branch as just fetched, runs count from ${countsFrom}, and ${item.code} hit only ${tickets} different ${tickets === 1 ? 'ticket' : 'tickets'} after that; it needs ${MIN_REPEATS}`;
  if (Date.parse(countsFrom) !== Date.parse(item.countsFrom)) return `on the base branch as just fetched, runs count from ${countsFrom}, not ${item.countsFrom}; run the report again so the evidence matches`;
  return undefined;
}

/** The change in plain words, with the same source wording as the pull request body. */
export function describeWorkflowChange(item: Pick<WorkflowProposal, 'rule' | 'field' | 'from' | 'fromSource' | 'to'>): string {
  if (item.rule === 'W1') return `switch the plan stage on (set ${item.field} to true; it is off now)`;
  return `set ${item.field} to ${String(item.to ?? '')} hours (before: ${describeGateExpirySource(item.from ?? 0, item.fromSource ?? 'default')})`;
}
