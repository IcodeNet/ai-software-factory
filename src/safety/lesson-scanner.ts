import type { Logger } from '../logging/logger';
import { LESSON_PATTERNS, type LessonPattern } from './lesson-patterns';

export type LessonScan = { safe: true } | { safe: false; matched: string[] };

/** Checks every text field of a lesson; the result names the pattern ids only, never the matched text. */
export function scanLessonText(fields: readonly string[], patterns: readonly LessonPattern[] = LESSON_PATTERNS): LessonScan {
  const matched = patterns.filter(({ pattern }) => fields.some((field) => pattern.test(field))).map(({ id }) => id);
  return matched.length === 0 ? { safe: true } : { safe: false, matched };
}

/** The log line for a dropped or quarantined lesson. The lesson text stays out of the log, as it may be the attack. */
export function logUnsafeLesson(logger: Pick<Logger, 'warn'>, details: { episodeId: string; matched: string[]; action: 'dropped' | 'quarantined' }): void {
  logger.warn({ episodeId: details.episodeId, patterns: details.matched, action: details.action }, 'unsafe lesson blocked');
}
