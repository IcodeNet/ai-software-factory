import fs from 'node:fs';
import path from 'node:path';
import type { FactoryDefinition } from '../definition/schema';
import { faultForCode } from '../fault/taxonomy';
import type { FailedJob } from './evidence';
import { activationOf, DEFINITION_TARGET, holdsHash, type InstructionLoad } from './instruction-loads';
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

/** One fixed workflow rule (ADR 0147, item 2). Only W2 is built; W1 is the next step. */
export interface WorkflowRule {
  id: 'W2';
  code: string;
  field: string;
}

export const WORKFLOW_RULES: readonly WorkflowRule[] = [{ id: 'W2', code: 'GATE_EXPIRED', field: EXPIRY_FIELD }];

export type WorkflowProposalStatus = 'would-propose' | 'no-definition' | 'outside-repository' | 'plan-off' | 'at-limit' | 'already-proposed' | 'declined' | 'on-remote' | 'cooling-down' | 'not-active' | 'too-few-tickets';

/** One rule the dry run looked at. Every field is a factory-made value. */
export interface WorkflowProposal {
  rule: WorkflowRule['id'];
  code: string;
  meaning: string;
  field: string;
  status: WorkflowProposalStatus;
  detail: string;
  from?: number;
  /** Where `from` comes from; only `section` is read the same way by every reader of the file. */
  fromSource?: GateExpirySource;
  to?: number;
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
}

export const workflowBranch = (rule: WorkflowRule, to: number) => `${WORKFLOW_BRANCH_PREFIX}${rule.id.toLowerCase()}-${to}`;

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
  if (source === 'GATE_EXPIRY_HOURS') return `not set in the file; ${hours} hours in effect from GATE_EXPIRY_HOURS`;
  if (source === 'limits.gateExpiryHours') return `not set in the plan section; ${hours} hours in effect from limits.gateExpiryHours in the file`;
  return `not set in the file; ${hours} hours in effect, the default`;
}

const later = (a: string | undefined, b: string | undefined) => (a === undefined ? b : b === undefined ? a : Date.parse(a) >= Date.parse(b) ? a : b);

/**
 * The workflow dry run (ADR 0147, step 5): for each rule whose fault code repeated on MIN_REPEATS tickets by the fixed
 * rules, says whether the factory would change factory.json, and why not when it would not. It reads files and asks
 * git, and never writes, fetches or pushes.
 */
export async function workflowDryRun(input: WorkflowDryRunInput, git: PersonaGit): Promise<WorkflowProposal[]> {
  const repeated = groupFailures(input.jobs).filter((group) => group.tickets >= MIN_REPEATS);
  const results: WorkflowProposal[] = [];
  for (const rule of WORKFLOW_RULES.filter((candidate) => repeated.some((group) => group.code === candidate.code))) {
    const base = { rule: rule.id, code: rule.code, meaning: faultForCode(rule.code)?.action ?? '', field: rule.field };
    const result = (status: WorkflowProposalStatus, detail: string, extra: Partial<WorkflowProposal> = {}): WorkflowProposal => ({ ...base, status, detail, ...extra });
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
    if (input.definition.workflows?.ticketToPr?.plan?.enabled !== true) {
      results.push(result('plan-off', `the plan stage is off in ${relative}, so no plan gate can expire; nothing to change`, { file: relative }));
      continue;
    }
    const inEffect = gateExpiryInEffect(input.definition, input.gateExpiryHours);
    if (inEffect === undefined) {
      results.push(result('at-limit', 'GATE_EXPIRY_HOURS in the shell or the settings file is not a whole number of hours, so the factory cannot tell the expiry it would raise', { file: relative }));
      continue;
    }
    const from = inEffect.hours;
    const fromSource = inEffect.source;
    const to = Math.min(from * 2, MAX_GATE_EXPIRY_HOURS);
    if (to <= from) {
      results.push(result('at-limit', `the plan gate already waits ${from} hours, the most allowed (${MAX_GATE_EXPIRY_HOURS}, a week)`, { file: relative, from, fromSource }));
      continue;
    }
    const branch = workflowBranch(rule, to);
    const onRemote = await git.remoteBranches(repo, 'factory-improve/');
    const others = onRemote.filter((name) => !name.startsWith('factory-improve/persona-'));
    if (others.length > 0) {
      const open = others.includes(branch) ? await git.openPullRequest(repo, branch) : 'unknown';
      if (open !== 'none' && open !== 'unknown') results.push(result('already-proposed', `already waiting for review in pull request ${open}`, { file: relative, from, fromSource, to }));
      else if (open === 'none') results.push(result('declined', `branch ${branch} is on the remote with no open pull request: a person closed it, or opening the pull request failed after the push; to allow it again, delete the branch: git push origin --delete ${branch}`, { file: relative, from, fromSource, to }));
      else results.push(result('on-remote', `a factory.json proposal branch is on the remote (${others.join(', ')}); it is waiting for review, was closed, or its pull request failed to open after the push, and only one factory.json proposal is open at a time`, { file: relative, from, fromSource, to }));
      continue;
    }
    const landed = await git.landedAt(repo, relative);
    if (landed !== undefined && input.now.getTime() - Date.parse(landed) < PROPOSAL_COOLDOWN_DAYS * DAY_MS) {
      results.push(result('cooling-down', `${relative} last changed on the base branch at ${landed}; no new workflow proposal until ${PROPOSAL_COOLDOWN_DAYS} days after that`, { file: relative, from, fromSource, to }));
      continue;
    }
    const sha256 = input.definitionSha256;
    const activation = activationOf(input.loads ?? [], DEFINITION_TARGET, holdsHash(sha256));
    if (!activation.active) {
      results.push(result('not-active', `the gateway has not recorded loading ${relative} as it is now (instruction_loads, written at start when IMPROVE_PROPOSE_TARGETS is set), so no run counts yet`, { file: relative, from, fromSource, to }));
      continue;
    }
    // The later of the two only ever moves the start later (ADR 0147, step 3b).
    const countsFrom = later(activation.since, landed) ?? activation.since;
    const group = groupFailures(input.jobs.filter((job) => Date.parse(job.createdAt) > Date.parse(countsFrom))).find((candidate) => candidate.code === rule.code);
    const tickets = group?.tickets ?? 0;
    if (tickets < MIN_REPEATS) {
      results.push(result('too-few-tickets', `${rule.code} hit ${tickets} different ${tickets === 1 ? 'ticket' : 'tickets'} after ${countsFrom}; it needs ${MIN_REPEATS}`, { file: relative, from, fromSource, to, countsFrom, tickets }));
      continue;
    }
    results.push(result('would-propose', `would set ${rule.field} from ${from} to ${to} hours in ${relative} on branch ${branch}`, { file: relative, from, fromSource, to, countsFrom, tickets, runs: group?.runs ?? [], sha256 }));
  }
  return results;
}
