import type { FailedJob } from './evidence';
import { activationOf, DEFINITION_TARGET, holdsMarker, personaTarget, type InstructionLoad } from './instruction-loads';
import { PERSONA_LESSONS } from './persona-lessons';
import { groupFailures } from './propose';
import { WORKFLOW_RULES } from './workflow-proposals';

const DAY_MS = 86_400_000;
/** The length of the "before" and the most of the "after" span, so the two counts are comparable. */
export const EARLIER_CHANGE_DAYS = 30;

/** One factory change now in effect, with how often its causes came back before and after it took effect (ADR 0147, item 6). */
export interface EarlierChange {
  kind: 'lesson' | 'workflow';
  /** A lesson id, or `field=value` for a workflow field a rule may set. */
  id: string;
  /** `persona:<id>` or `factory.json`. */
  target: string;
  /** The fault codes the change is meant to bring down. */
  codes: string[];
  /** When the gateway first ran with it, from instruction_loads. */
  activeSince: string;
  before: { from: string; tickets: number; days: number };
  after: { to: string; tickets: number; days: number };
}

/** The markers the newest present row of a target holds: what is in effect now. */
function markersNow(loads: readonly InstructionLoad[], target: string): string[] {
  const rows = loads.filter((load) => load.target === target);
  const newest = rows.at(-1);
  return newest === undefined || !newest.present ? [] : newest.markers;
}

/** Different tickets with any of the codes, by the fixed rules only, created after `from` and up to `to`. */
function ticketsIn(jobs: readonly FailedJob[], codes: readonly string[], from: number, to: number): number {
  const inSpan = jobs.filter((job) => Date.parse(job.createdAt) > from && Date.parse(job.createdAt) <= to);
  const keys = new Set(groupFailures(inSpan).filter((group) => codes.includes(group.code)).flatMap((group) => group.runs.map((run) => run.ticket)));
  return keys.size;
}

/**
 * Pure: every factory lesson and workflow value in effect now, by the newest gateway start, with the tickets its causes
 * hit in the 30 days before it became active and in the time since (at most 30 days). Only factory-made values; a
 * small count proves little, and other changes land too, so this is for a reviewer to read, not a verdict.
 */
export function earlierChanges(loads: readonly InstructionLoad[], jobs: readonly FailedJob[], now: Date): EarlierChange[] {
  const changes: EarlierChange[] = [];
  const add = (kind: EarlierChange['kind'], id: string, target: string, codes: string[], marker: string) => {
    const activation = activationOf(loads, target, holdsMarker(marker));
    if (!activation.active) return;
    const since = Date.parse(activation.since);
    const beforeFrom = since - EARLIER_CHANGE_DAYS * DAY_MS;
    const afterTo = Math.min(now.getTime(), since + EARLIER_CHANGE_DAYS * DAY_MS);
    changes.push({
      kind,
      id,
      target,
      codes,
      activeSince: activation.since,
      before: { from: new Date(beforeFrom).toISOString(), tickets: ticketsIn(jobs, codes, beforeFrom, since), days: EARLIER_CHANGE_DAYS },
      after: { to: new Date(afterTo).toISOString(), tickets: ticketsIn(jobs, codes, since, afterTo), days: Math.max(0, Math.floor((afterTo - since) / DAY_MS)) },
    });
  };
  for (const lesson of PERSONA_LESSONS) {
    if (markersNow(loads, personaTarget(lesson.persona)).includes(lesson.id)) add('lesson', lesson.id, personaTarget(lesson.persona), [lesson.code], lesson.id);
  }
  const definitionMarkers = markersNow(loads, DEFINITION_TARGET);
  for (const rule of WORKFLOW_RULES) {
    const marker = definitionMarkers.find((candidate) => candidate.startsWith(`${rule.field}=`));
    // W1 counts only when it switched the stage on; a plan stage written as off is not a change of the loop's.
    if (marker === undefined || (rule.id === 'W1' && marker !== `${rule.field}=true`)) continue;
    add('workflow', marker, DEFINITION_TARGET, [...rule.codes], marker);
  }
  return changes;
}

/** The earliest start any change needs evidence from: 30 days before the oldest activation, for the wider ledger read. */
export function earliestNeeded(loads: readonly InstructionLoad[], now: Date): Date | undefined {
  const starts = earlierChanges(loads, [], now).map((change) => Date.parse(change.before.from));
  return starts.length === 0 ? undefined : new Date(Math.min(...starts));
}
