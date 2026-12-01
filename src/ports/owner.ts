import type { RedactedWorkEvent } from './work-event';

/** Suggests who should look at a change or a defect. A suggestion only; a human or a rule assigns. */
export type OwnerEvidenceKind = 'codeowners' | 'recent_commits' | 'past_incident' | 'service_catalogue' | 'rule';

export interface OwnerEvidence {
  kind: OwnerEvidenceKind;
  /** What was found, for example `CODEOWNERS line 14` or a commit hash. */
  detail: string;
}

export interface OwnerSuggestion {
  /** Team or person handle as the tracker knows it. */
  owner: string;
  /** 0..1. */
  confidence: number;
  evidence: OwnerEvidence[];
}

export interface OwnerPort {
  readonly id: string;
  /** Best first. An empty list means no owner was found and the event goes to the default queue. */
  suggest(files: string[], event: RedactedWorkEvent): Promise<OwnerSuggestion[]>;
}
