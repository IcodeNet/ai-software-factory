import { classifyStop, FAULT_CODES, faultForCode } from '../fault/taxonomy';
import { parseDefinition } from '../definition/load';
import type { FactoryDefinition } from '../definition/schema';
import { ticketSlug } from '../lib/ticket-slug';
import type { FailedJob, LessonOutcome } from './evidence';

/** A cause must hold this many different tickets before it is called repeated; one or two can be bad luck. */
export const MIN_REPEATS = 3;
/** The AGENT_TIMEOUT_MS default in src/config/env.ts, used when the definition leaves the time limit out. */
export const DEFAULT_AGENT_TIMEOUT_MS = 900_000;
/** The time limit is never proposed above four hours; past that a ticket wants splitting, not more time. */
export const MAX_AGENT_TIMEOUT_MS = 14_400_000;

/** One failed run as evidence. Only factory-made values: the job id, a branch-safe ticket id, the time and the kept branch. */
export interface EvidenceRun {
  jobId: string;
  ticket: string;
  state: FailedJob['state'];
  at: string;
  branch?: string;
}

export interface FailureGroup {
  /** A fault code from src/fault/taxonomy.ts. */
  code: string;
  /** The fault's fixed next-step sentence, which explains the code in plain words. */
  meaning: string;
  tickets: number;
  runs: EvidenceRun[];
}

export interface DefinitionChange {
  field: string;
  /** What the field is, in plain words. */
  label: string;
  /** The from and to values in plain units, such as "15 minutes to 30 minutes". */
  plain: string;
  from: number;
  to: number;
  /** The fault code that motivated it. */
  cause: string;
  why: string;
}

export interface Proposal {
  repeated: FailureGroup[];
  /** Causes seen on fewer than MIN_REPEATS tickets: listed, never acted on. */
  rare: Array<{ code: string; tickets: number }>;
  changes: DefinitionChange[];
  lessons: LessonOutcome[];
  /** The definition with every change applied and checked against the schema; absent when none was given or nothing changes. */
  definition?: FactoryDefinition;
  problems: string[];
}

const HELD_CODE = /^held \(([A-Z_]+)\)/;
const KEPT_BRANCH = /kept on (quarantine\/[a-z0-9._-]+)/;

/** The code the result line names, or the taxonomy's reading of the error; never text copied from either. */
export function faultCodeOf(job: FailedJob): string {
  const named = job.result === undefined ? undefined : HELD_CODE.exec(job.result)?.[1];
  if (named !== undefined && FAULT_CODES.includes(named)) return named;
  return classifyStop('failed', job.lastError ?? job.result ?? '').code;
}

function evidenceRun(job: FailedJob): EvidenceRun {
  const branch = job.result === undefined ? undefined : KEPT_BRANCH.exec(job.result)?.[1];
  return { jobId: job.id, ticket: ticketSlug(job.key), state: job.state, at: job.createdAt, ...(branch === undefined ? {} : { branch }) };
}

/** Deterministic: the same rows always give the same groups, most tickets first, then by code. */
export function groupFailures(jobs: readonly FailedJob[]): FailureGroup[] {
  const groups = new Map<string, { runs: EvidenceRun[]; keys: Set<string> }>();
  for (const job of jobs) {
    const code = faultCodeOf(job);
    const group = groups.get(code) ?? { runs: [], keys: new Set<string>() };
    group.runs.push(evidenceRun(job));
    group.keys.add(job.key);
    groups.set(code, group);
  }
  return [...groups.entries()]
    .map(([code, group]) => ({ code, meaning: faultForCode(code)?.action ?? '', tickets: group.keys.size, runs: group.runs }))
    .sort((a, b) => b.tickets - a.tickets || a.code.localeCompare(b.code));
}

type Rule = (definition: FactoryDefinition | undefined, cause: string) => { change: DefinitionChange; apply: (definition: FactoryDefinition) => FactoryDefinition } | undefined;

/**
 * Only causes with one safe, bounded change in the definition. Every other cause (a failing check, a spending limit, a
 * risky change) needs a person's judgement, so the report gives its fixed advice and proposes nothing.
 */
const RULES: Record<string, Rule> = {
  AGENT_TIMED_OUT: (definition, cause) => {
    const from = definition?.agents?.timeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
    const to = Math.min(from * 2, MAX_AGENT_TIMEOUT_MS);
    if (to <= from) return undefined;
    const why = `Agent runs kept hitting the time limit; doubling it (at most ${MAX_AGENT_TIMEOUT_MS / 60_000} minutes) gives long tickets room to finish`;
    const plain = `${from / 60_000} minutes to ${to / 60_000} minutes`;
    return { change: { field: 'agents.timeoutMs', label: 'agent time limit', plain, from, to, cause, why }, apply: (current) => ({ ...current, agents: { ...current.agents, timeoutMs: to } }) };
  },
};

/** Pure: groups the failures, keeps the repeated ones and proposes the changes the rules allow, checked against the schema. */
export function buildProposal(jobs: readonly FailedJob[], lessons: readonly LessonOutcome[], definition: FactoryDefinition | undefined): Proposal {
  const groups = groupFailures(jobs);
  const repeated = groups.filter((group) => group.tickets >= MIN_REPEATS);
  const rare = groups.filter((group) => group.tickets < MIN_REPEATS).map(({ code, tickets }) => ({ code, tickets }));
  const changes: DefinitionChange[] = [];
  let next = definition;
  for (const group of repeated) {
    const rule = Object.hasOwn(RULES, group.code) ? RULES[group.code] : undefined;
    const proposed = rule?.(definition, group.code);
    if (proposed === undefined) continue;
    changes.push(proposed.change);
    if (next !== undefined) next = proposed.apply(next);
  }
  const base = { repeated, rare, changes, lessons: [...lessons] };
  if (next === undefined || changes.length === 0) return { ...base, problems: [] };
  const checked = parseDefinition(JSON.stringify(next));
  return checked.ok ? { ...base, definition: checked.definition, problems: [] } : { ...base, problems: checked.problems };
}
