import { z } from 'zod';

export const SCAN_DIMENSIONS = ['testing', 'security', 'design', 'other'] as const;
export type ScanDimension = (typeof SCAN_DIMENSIONS)[number];

export const FINDING_SEVERITIES = ['low', 'medium', 'high'] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

/**
 * One gap a scanner found. `fingerprint` must be the same text for the same gap on every run,
 * so the dedupe store can tell a new gap from one that already has a ticket.
 */
export const findingSchema = z.strictObject({
  fingerprint: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  body: z.string().max(4000),
  severity: z.enum(FINDING_SEVERITIES),
  file: z.string().max(300).optional(),
});

export type Finding = z.infer<typeof findingSchema>;

export interface ScanOutcome {
  findings: Finding[];
  /** Output lines that were not a valid finding, counted so a broken scanner is visible and not silent. */
  rejected: number;
}

/** Looks for gaps in a repository. A scanner reads the repository and reports; it never writes to it or to a tracker. */
export interface ScannerPort {
  readonly id: string;
  readonly dimension: ScanDimension;
  scan(repoPath: string, signal?: AbortSignal): Promise<ScanOutcome>;
}

export class ScannerUnavailableError extends Error {
  constructor(
    readonly scanner: string,
    reason: string,
  ) {
    super(`scanner ${scanner} unavailable: ${reason}`);
    this.name = 'ScannerUnavailableError';
  }
}
