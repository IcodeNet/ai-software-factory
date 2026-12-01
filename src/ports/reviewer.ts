/** One concrete problem a reviewer found; the repair run reads these instead of a score. */
export interface ReviewFinding {
  file: string;
  note: string;
}

/** Most extra asks a deployment may allow per reviewer; each one is another agent run. */
export const MAX_REASKS = 2;

export const REVIEWER_ADAPTER_IDS = ['decision-score', 'persona-agent'] as const;
export type ReviewerAdapterId = (typeof REVIEWER_ADAPTER_IDS)[number];

/** Personas a review panel may use. All are read-only defaults; `verifier` tries to break the change rather than check it. */
export const REVIEW_PANEL_PERSONA_IDS = ['reviewer', 'code-reviewer', 'verifier'] as const;
export type ReviewPanelPersonaId = (typeof REVIEW_PANEL_PERSONA_IDS)[number];
