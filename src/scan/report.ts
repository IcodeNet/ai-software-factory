import type { DedupeStore } from '../dedupe/sqlite-dedupe';
import { redactGateText } from '../gate/redact';
import { FINDING_SEVERITIES, type Finding, type FindingSeverity, type ScanDimension } from '../ports/scanner';
import type { DryRunDraft, TicketDraft, TicketPort, TicketRef } from '../ports/ticket';

export interface ReportOptions {
  scannerId: string;
  dimension: ScanDimension;
  /** The tracker project the tickets go to. */
  project: string;
  ticketType: string;
  minSeverity: FindingSeverity;
  maxTickets: number;
  /** When true nothing is sent to the tracker; the drafts are returned for a person to read. */
  dryRun: boolean;
  /** Correlation prefix, so a ticket can be traced to the scan that made it. */
  runId: string;
}

export interface ReportDeps {
  ticket: Pick<TicketPort, 'create'>;
  dedupe: Pick<DedupeStore, 'claim' | 'seen' | 'release'>;
}

export interface Created {
  fingerprint: string;
  ref?: TicketRef;
  draft: TicketDraft;
}

export interface ScanReport {
  total: number;
  /** Below the severity floor: listed, never ticketed. */
  belowSeverity: Finding[];
  /** The tracker (or an earlier run) already has a ticket for this gap. */
  duplicates: Finding[];
  /** New and eligible, but the per-run cap was reached. Kept for the next run, not lost. */
  heldBack: Finding[];
  created: Created[];
  /** Tickets the tracker refused. The fingerprint is released, so the next run tries again. */
  failed: Array<{ fingerprint: string; reason: string }>;
  dryRun: boolean;
}

const RANK: Record<FindingSeverity, number> = Object.fromEntries(FINDING_SEVERITIES.map((severity, index) => [severity, index])) as Record<FindingSeverity, number>;

export function atLeast(severity: FindingSeverity, floor: FindingSeverity): boolean {
  return RANK[severity] >= RANK[floor];
}

/** Highest severity first, then by fingerprint, so which gaps get the limited tickets is the same on every run. */
export function byPriority(left: Finding, right: Finding): number {
  const gap = RANK[right.severity] - RANK[left.severity];
  return gap !== 0 ? gap : left.fingerprint.localeCompare(right.fingerprint);
}

export function draftFor(finding: Finding, options: ReportOptions): TicketDraft {
  const where = finding.file === undefined ? '' : `\n\nFile: ${finding.file}`;
  return {
    project: options.project,
    title: redactGateText(finding.title),
    body: redactGateText(`${finding.body}${where}\n\nFound by the ${options.scannerId} scan (${options.dimension}).`),
    type: options.ticketType,
    labels: ['factory-scan', options.dimension, options.scannerId],
    correlationId: `${options.runId}:${finding.fingerprint}`,
    ...(finding.severity === 'high' ? { priority: 'high' } : {}),
  };
}

function isDryRun(result: TicketRef | DryRunDraft): result is DryRunDraft {
  return 'mode' in result && result.mode === 'dry-run';
}

/**
 * Decides which findings become tickets. A fingerprint is claimed with the dedupe store only when a ticket is
 * really going to be made, so a held-back or below-floor gap stays eligible for a later run. In a dry run nothing
 * is claimed and nothing is sent, so running it again shows the same drafts.
 */
export async function reportFindings(findings: Finding[], options: ReportOptions, deps: ReportDeps): Promise<ScanReport> {
  const report: ScanReport = { total: findings.length, belowSeverity: [], duplicates: [], heldBack: [], created: [], failed: [], dryRun: options.dryRun };
  const seen = new Set<string>();
  const eligible: Finding[] = [];
  for (const finding of [...findings].sort(byPriority)) {
    if (seen.has(finding.fingerprint)) continue;
    seen.add(finding.fingerprint);
    if (atLeast(finding.severity, options.minSeverity)) eligible.push(finding);
    else report.belowSeverity.push(finding);
  }

  for (const finding of eligible) {
    if (report.created.length + report.failed.length >= options.maxTickets) {
      report.heldBack.push(finding);
      continue;
    }
    const draft = draftFor(finding, options);
    const key = `scan:${options.scannerId}:${finding.fingerprint}`;
    if (options.dryRun) {
      if (deps.dedupe.seen(key)) {
        report.duplicates.push(finding);
        continue;
      }
      const preview = await deps.ticket.create(draft, { dryRun: true });
      if (isDryRun(preview)) report.created.push({ fingerprint: finding.fingerprint, draft });
      continue;
    }
    if (deps.dedupe.claim(key, draft.correlationId).duplicate) {
      report.duplicates.push(finding);
      continue;
    }
    try {
      const ref = await deps.ticket.create(draft);
      report.created.push({ fingerprint: finding.fingerprint, ref, draft });
    } catch (error) {
      deps.dedupe.release(key);
      report.failed.push({ fingerprint: finding.fingerprint, reason: error instanceof Error ? redactGateText(error.message) : 'unknown error' });
    }
  }
  return report;
}
