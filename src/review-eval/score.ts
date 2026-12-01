import Decimal from 'decimal.js';
import { z } from 'zod';
import type { ReviewFinding } from '../ports/reviewer';

export const DEFECT_CLASSES = ['reimplemented_primitive', 'doubly_owned', 'wrong_behaviour', 'swallowed_error', 'weak_test', 'false_claim'] as const;

const fileMap = z.record(z.string().regex(/^[A-Za-z0-9._/-]+$/).refine((name) => !name.split('/').includes('..') && !name.startsWith('/'), 'must stay inside the case'), z.string());

export const reviewCaseSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    acceptanceCriteria: z.string().min(1),
    before: fileMap,
    after: fileMap,
    /** What was planted. Never shown to the reviewer: only the diff and the criteria are. */
    planted: z.object({ class: z.enum(DEFECT_CLASSES), file: z.string().min(1), mechanism: z.array(z.string().min(2)).min(1) }).optional(),
  })
  .strict();

export type ReviewCase = z.infer<typeof reviewCaseSchema>;

export interface ReviewVerdict {
  approved: boolean;
  findings: readonly ReviewFinding[];
}

export type CaseScore = 'caught' | 'missed' | 'named_file_only' | 'clean_passed' | 'false_alarm';

/**
 * A planted defect counts as caught only when the review rejects AND one finding names the file AND says the
 * mechanism. Naming the file alone is not a catch: a reviewer that rejects every change would otherwise score 100%.
 */
export function scoreCase(reviewCase: ReviewCase, verdict: ReviewVerdict): CaseScore {
  const planted = reviewCase.planted;
  if (planted === undefined) return verdict.approved ? 'clean_passed' : 'false_alarm';
  if (verdict.approved) return 'missed';
  const onFile = verdict.findings.filter((finding) => finding.file.endsWith(planted.file));
  if (onFile.length === 0) return 'missed';
  const words = planted.mechanism.map((word) => word.toLowerCase());
  const saysMechanism = onFile.some((finding) => words.some((word) => finding.note.toLowerCase().includes(word)));
  return saysMechanism ? 'caught' : 'named_file_only';
}

export interface CatchRate {
  planted: number;
  caught: number;
  clean: number;
  falseAlarms: number;
  /** Whole percent, rounded down so a rate is never shown better than it is. */
  catchPercent: number;
  falseAlarmPercent: number;
}

function percent(part: number, whole: number): number {
  return whole === 0 ? 0 : new Decimal(part).times(100).dividedBy(whole).floor().toNumber();
}

export function catchRate(scores: readonly CaseScore[]): CatchRate {
  const planted = scores.filter((score) => score !== 'clean_passed' && score !== 'false_alarm').length;
  const caught = scores.filter((score) => score === 'caught').length;
  const clean = scores.length - planted;
  const falseAlarms = scores.filter((score) => score === 'false_alarm').length;
  return { planted, caught, clean, falseAlarms, catchPercent: percent(caught, planted), falseAlarmPercent: percent(falseAlarms, clean) };
}
