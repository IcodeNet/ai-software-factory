import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { parseDiffPaths } from '../lib/diff-paths';
import { headTail } from '../lib/truncate';
import { redactGateText } from '../gate/redact';
import { logUnsafeLesson, scanLessonText } from '../safety';
import type { Logger } from '../logging/logger';
import type { Episode, MemoryStore } from './sqlite-store';

export interface Lesson {
  failureReason: string;
  remedy: string;
}

export type Summariser = (prompt: string) => Promise<string>;

export interface DistilInput {
  ticketId: string;
  errorLog: string;
  resolvedDiff: string;
  category: string;
}

const lessonSchema = z.object({
  failureReason: z.string().trim().min(1).max(500),
  remedy: z.string().trim().min(1).max(500),
});

const LOG_EXCERPT_BYTES = 1500;
const SIGNATURE_CHARS = 200;

export function firstErrorLine(errorLog: string): string {
  const lines = errorLog
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const errorLine = lines.find((line) => /error|fail|expected|cannot|not found|TS\d{4}/i.test(line));
  return (errorLine ?? lines[0] ?? 'unknown failure').slice(0, SIGNATURE_CHARS);
}

/** A diff whose paths cannot be read gives no files; the lesson is kept without them. */
export function changedFiles(diff: string): string[] {
  const read = parseDiffPaths(diff);
  return read.ok ? [...read.paths] : [];
}

/** Used when the summariser is off or returns junk, so a healed run always leaves a searchable lesson. */
export function fallbackLesson(errorLog: string, resolvedDiff: string): Lesson {
  const files = changedFiles(resolvedDiff);
  const where = files.length > 0 ? ` Check ${files.slice(0, 5).join(', ')}.` : '';
  return {
    failureReason: firstErrorLine(errorLog),
    remedy: `Verify this before finishing: ${firstErrorLine(errorLog)}.${where}`,
  };
}

export function buildDistilPrompt(errorLog: string, resolvedDiff: string): string {
  return [
    'Analyse this resolved error and write one reusable rule for coding agents.',
    'Error:',
    headTail(errorLog, LOG_EXCERPT_BYTES),
    'Applied fix diff:',
    headTail(resolvedDiff, LOG_EXCERPT_BYTES),
    'Return strict JSON: {"failureReason": "one-sentence root cause", "remedy": "one-sentence constraint that prevents it"}',
  ].join('\n');
}

export class Reflector {
  constructor(
    private readonly store: MemoryStore,
    private readonly summarise: Summariser,
    private readonly logger: Logger,
  ) {}

  /**
   * A model-written lesson that trips the scanner is dropped and the plain fallback is stored instead. The store
   * scans again, so a fallback built from hostile test output is quarantined there.
   */
  async distil(input: DistilInput): Promise<Episode> {
    const lesson = await this.summariseLesson(input);
    const episode: Episode = {
      id: `ep-${randomUUID()}`,
      category: input.category,
      triggerSignature: firstErrorLine(input.errorLog),
      contextSummary: `Ticket ${input.ticketId}; files: ${changedFiles(input.resolvedDiff).slice(0, 10).join(', ') || 'none'}`,
      failureReason: lesson.failureReason,
      remedy: lesson.remedy,
    };
    const outcome = this.store.recordEpisode(episode);
    const message = outcome.status === 'stored' ? 'lesson recorded' : outcome.status === 'merged' ? 'lesson merged into a near-duplicate' : 'lesson quarantined';
    this.logger.info({ ticketId: input.ticketId, episodeId: outcome.id, category: episode.category }, message);
    return episode;
  }

  private async summariseLesson(input: DistilInput): Promise<Lesson> {
    try {
      const raw = await this.summarise(buildDistilPrompt(input.errorLog, input.resolvedDiff));
      const parsed = lessonSchema.safeParse(JSON.parse(raw));
      if (parsed.success) {
        const scan = scanLessonText([parsed.data.failureReason, parsed.data.remedy]);
        if (scan.safe) return parsed.data;
        logUnsafeLesson(this.logger, { episodeId: `ticket ${input.ticketId}`, matched: scan.matched, action: 'dropped' });
      } else {
        this.logger.warn({ ticketId: input.ticketId }, 'summariser returned an invalid lesson; using fallback');
      }
    } catch (error) {
      this.logger.warn({ ticketId: input.ticketId, reason: redactGateText(error instanceof Error ? error.message : 'unknown') }, 'summariser failed; using fallback');
    }
    return fallbackLesson(input.errorLog, input.resolvedDiff);
  }
}
