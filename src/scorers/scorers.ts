import { z } from 'zod';
import { RISK_TIERS } from '../change-risk/measure';
import type { RunEventInput } from '../ports/run-event';

/** Rule scorers only read counts and labels already on the run events, so no ticket or agent text is involved. */
export const SCORER_IDS = ['verify-first-try', 'review-rejections', 'attempts-used', 'change-size'] as const;
export type ScorerId = (typeof SCORER_IDS)[number];

/** One scorer's grade of one finished run, stored on its `run.finished` event as `payload.scores`. */
export interface RunScore {
  id: ScorerId;
  label: 'pass' | 'fail';
  /** 0 to 1, two decimals; `pass` when at or above the threshold. */
  score: number;
  /** One short line built from counts and labels, never from run or ticket text. */
  reason: string;
}

export type ScoredEvent = Pick<RunEventInput, 'type' | 'step' | 'payload'>;

/**
 * A check that grades a finished run. `rule` scorers are pure functions of the run's events. A `judge` kind (a model
 * grading the run) is reserved for a later part: it must wrap any run or ticket text with `untrustedBlock` (ADR 0127).
 */
export interface RunScorer {
  id: ScorerId;
  kind: 'rule';
  /** Undefined when the run gives this scorer nothing to grade, such as a run with no verify step. */
  grade(events: readonly ScoredEvent[]): { score: number; reason: string } | undefined;
}

const attemptPayload = z.object({ attempt: z.number().int().positive(), maxAttempts: z.number().int().positive().optional() });
const reviewPayload = z.object({ review: z.object({ approved: z.boolean() }) });
const riskPayload = z.object({ changeRisk: z.enum(RISK_TIERS), files: z.number(), lines: z.number() });

const parsed = <T>(schema: z.ZodType<T>, events: readonly ScoredEvent[], match: (event: ScoredEvent) => boolean): T[] =>
  events.filter(match).flatMap((event) => {
    const result = schema.safeParse(event.payload);
    return result.success ? [result.data] : [];
  });

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

const verifyFirstTry: RunScorer = {
  id: 'verify-first-try',
  kind: 'rule',
  grade(events) {
    if (!events.some((event) => event.type === 'step.started' && event.step === 'verify')) return undefined;
    const passed = parsed(attemptPayload, events, (event) => event.type === 'step.finished' && event.step === 'verify')[0];
    if (passed === undefined) return { score: 0, reason: 'verify never passed' };
    return { score: passed.attempt === 1 ? 1 : 0, reason: `verify passed on attempt ${passed.attempt}` };
  },
};

const reviewRejections: RunScorer = {
  id: 'review-rejections',
  kind: 'rule',
  grade(events) {
    const reviews = parsed(reviewPayload, events, (event) => event.step === 'verify' && (event.type === 'step.finished' || event.type === 'step.failed'));
    if (reviews.length === 0) return undefined;
    const rejected = reviews.filter((each) => !each.review.approved).length;
    return { score: Math.round((1 / (1 + rejected)) * 100) / 100, reason: `${plural(rejected, 'review rejection')} in ${plural(reviews.length, 'review')}` };
  },
};

const attemptsUsed: RunScorer = {
  id: 'attempts-used',
  kind: 'rule',
  grade(events) {
    const starts = parsed(attemptPayload, events, (event) => event.type === 'step.started');
    const allowed = Math.max(0, ...starts.map((each) => each.maxAttempts ?? 0));
    if (allowed === 0) return undefined;
    const used = Math.max(...starts.map((each) => each.attempt));
    // One attempt scores 1; using every allowed attempt scores 1/allowed.
    return { score: Math.round(((allowed - used + 1) / allowed) * 100) / 100, reason: `${used} of ${plural(allowed, 'attempt')} used` };
  },
};

const RISK_SCORE = { low: 1, medium: 0.5, high: 0 } as const;

const changeSize: RunScorer = {
  id: 'change-size',
  kind: 'rule',
  grade(events) {
    const risk = parsed(riskPayload, events, (event) => event.type === 'step.finished')[0];
    if (risk === undefined) return undefined;
    return { score: RISK_SCORE[risk.changeRisk], reason: `change risk ${risk.changeRisk}: ${plural(risk.files, 'file')}, ${plural(risk.lines, 'line')}` };
  },
};

export const SCORERS: Readonly<Record<ScorerId, RunScorer>> = { 'verify-first-try': verifyFirstTry, 'review-rejections': reviewRejections, 'attempts-used': attemptsUsed, 'change-size': changeSize };

/** Grades a finished run with each enabled scorer; a scorer with nothing to grade is left out. */
export function scoreRun(events: readonly ScoredEvent[], enabled: readonly ScorerId[], threshold: number): RunScore[] {
  return enabled.flatMap((id) => {
    const grade = SCORERS[id].grade(events);
    return grade === undefined ? [] : [{ id, label: grade.score >= threshold ? 'pass' : 'fail', score: grade.score, reason: grade.reason }];
  });
}

/** Reads `payload.scores` from a stored `run.finished` event; anything malformed is dropped. */
export const runScoresSchema = z.array(z.object({ id: z.enum(SCORER_IDS), label: z.enum(['pass', 'fail']), score: z.number(), reason: z.string() }));

/** How often each scorer passed, in the order the scorers are listed in SCORER_IDS. */
export interface ScorerTally {
  id: ScorerId;
  /** Runs this scorer graded. */
  graded: number;
  passed: number;
  /** passed / graded, four decimals. */
  passRate: number;
}

export function tallyScores(scores: readonly RunScore[]): ScorerTally[] {
  return SCORER_IDS.flatMap((id) => {
    const mine = scores.filter((score) => score.id === id);
    const passed = mine.filter((score) => score.label === 'pass').length;
    return mine.length === 0 ? [] : [{ id, graded: mine.length, passed, passRate: Math.round((passed / mine.length) * 10000) / 10000 }];
  });
}
