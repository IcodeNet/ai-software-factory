import { faultForCode } from '../fault/taxonomy';
import { MAX_JOBS, type FailedJob } from './evidence';
import { activationOf, DEFINITION_TARGET, holdsMarker, personaTarget, type InstructionLoad } from './instruction-loads';
import { PERSONA_LESSONS } from './persona-lessons';
import { groupFailures } from './propose';
import { EXPIRY_FIELD, PLAN_ENABLED_FIELD, WORKFLOW_RULES } from './workflow-proposals';

const DAY_MS = 86_400_000;
/** The length of the "before" and the most of the "after" span, so the two counts are comparable. */
export const EARLIER_CHANGE_DAYS = 30;
/** The report never reads further back than this, as `--days` cannot. */
export const EARLIER_CHANGE_MAX_DAYS = 365;

/** A count of different tickets over a span, or why it is not known exactly. */
export interface SpanCount {
  from: string;
  to: string;
  days: number;
  tickets: number;
  /** Set when the count may be too low (the read reached its row limit, or the span starts before the report reads), or is not known at all (the whole span is before that). */
  incomplete?: 'row-limit' | 'too-old' | 'not-read';
}

/**
 * One change in effect by the newest gateway start, with how often its causes came back before and after it took
 * effect (ADR 0147, item 6): a factory lesson, the plan stage switched on, or the plan gate expiry in effect, whoever set them.
 */
export interface EarlierChange {
  kind: 'lesson' | 'workflow';
  /** A lesson id, or `field=value` for the plan stage or the plan gate expiry. */
  id: string;
  /** `persona:<id>` or `factory.json`. */
  target: string;
  /** The fault codes the change is meant to bring down, each with its fixed meaning. */
  codes: Array<{ code: string; meaning: string }>;
  /** When the gateway first ran with it, from instruction_loads. */
  activeSince: string;
  /** On a plan gate expiry only: the plan stage is not switched on, so no plan gate opens and the expiry does nothing now. */
  planOff?: true;
  before: SpanCount;
  after: SpanCount;
}

/** Reads the failed and held runs created in a span; the report passes the ledger read. */
export type ReadRuns = (fromIso: string, toIso: string) => readonly FailedJob[];

/** The markers the newest present row of a target holds: what is in effect now. */
function markersNow(loads: readonly InstructionLoad[], target: string): string[] {
  const newest = loads.filter((load) => load.target === target).at(-1);
  return newest === undefined || !newest.present ? [] : newest.markers;
}

/**
 * Different tickets with any of the codes, by the fixed rules only, in one span read on its own. A span that starts
 * before the report's one-year limit is read from the limit and marked; so is a read that returned MAX_JOBS rows.
 */
function countSpan(read: ReadRuns, codes: readonly string[], from: number, to: number, now: Date): SpanCount {
  const limit = now.getTime() - EARLIER_CHANGE_MAX_DAYS * DAY_MS;
  const start = Math.max(from, limit);
  const jobs = start < to ? read(new Date(start).toISOString(), new Date(to).toISOString()) : [];
  const inSpan = jobs.filter((job) => Date.parse(job.createdAt) > start && Date.parse(job.createdAt) <= to);
  const tickets = new Set(groupFailures(inSpan).filter((group) => codes.includes(group.code)).flatMap((group) => group.runs.map((run) => run.ticket))).size;
  const incomplete = to <= limit ? 'not-read' : jobs.length >= MAX_JOBS ? 'row-limit' : from < limit ? 'too-old' : undefined;
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), days: Math.max(0, Math.floor((to - from) / DAY_MS)), tickets, ...(incomplete === undefined ? {} : { incomplete }) };
}

/**
 * Every factory lesson in a persona file, the plan stage switched on, and the plan gate expiry in effect (whoever set
 * them), by the newest gateway start, with the tickets their causes hit in the 30 days before each became active and in
 * the time since (at most 30 days). Only factory-made values; a small count proves little, and other changes land too.
 */
export function earlierChanges(loads: readonly InstructionLoad[], now: Date, read: ReadRuns): EarlierChange[] {
  const changes: EarlierChange[] = [];
  const add = (kind: EarlierChange['kind'], id: string, target: string, codes: readonly string[], marker: string, planOff = false) => {
    const activation = activationOf(loads, target, holdsMarker(marker));
    if (!activation.active) return;
    const since = Date.parse(activation.since);
    changes.push({
      kind,
      id,
      target,
      codes: codes.map((code) => ({ code, meaning: faultForCode(code)?.action ?? '' })),
      activeSince: activation.since,
      ...(planOff ? { planOff: true as const } : {}),
      before: countSpan(read, codes, since - EARLIER_CHANGE_DAYS * DAY_MS, since, now),
      after: countSpan(read, codes, since, Math.min(now.getTime(), since + EARLIER_CHANGE_DAYS * DAY_MS), now),
    });
  };
  for (const lesson of PERSONA_LESSONS) {
    if (markersNow(loads, personaTarget(lesson.persona)).includes(lesson.id)) add('lesson', lesson.id, personaTarget(lesson.persona), [lesson.code], lesson.id);
  }
  const definitionMarkers = markersNow(loads, DEFINITION_TARGET);
  for (const rule of WORKFLOW_RULES) {
    const marker = definitionMarkers.find((candidate) => candidate.startsWith(`${rule.field}=`));
    // A plan stage written as off is no change towards care, so only `true` is listed.
    if (marker === undefined || (rule.field === PLAN_ENABLED_FIELD && marker !== `${rule.field}=true`)) continue;
    add('workflow', marker, DEFINITION_TARGET, rule.codes, marker, rule.field === EXPIRY_FIELD && !definitionMarkers.includes(`${PLAN_ENABLED_FIELD}=true`));
  }
  return changes;
}

/** The change in plain words, with the field named in brackets for a reader who wants to find it. */
export function describeEarlierChange(change: Pick<EarlierChange, 'kind' | 'id' | 'target' | 'planOff'>): string {
  if (change.kind === 'lesson') return `lesson ${change.id} in the ${change.target.replace(/^persona:/, '')} persona`;
  if (change.id === `${PLAN_ENABLED_FIELD}=true`) return `the plan stage is on (${PLAN_ENABLED_FIELD}) in factory.json`;
  if (change.id.startsWith(`${EXPIRY_FIELD}=`)) return `the plan gate waits ${change.id.slice(EXPIRY_FIELD.length + 1)} hours (${EXPIRY_FIELD}) in factory.json${change.planOff === true ? ' (the plan stage is off)' : ''}`;
  return `${change.id} in factory.json`;
}
