import { headTail } from '../lib/truncate';
import type { Logger } from '../logging/logger';
import { choiceOf, DecisionUnavailableError, probabilityOf, type DecisionPort } from '../ports/decision';
import type { ReviewFinding } from '../ports/reviewer';

export type RepairTier = 'low_fix' | 'high_fix' | 'unfixable';

export interface ReviewResult {
  approved: boolean;
  feedback: string;
  provider: string;
  /** Set by reviewers that point at files; the repair prompt lists them. Score-based review leaves it out. */
  findings?: ReviewFinding[];
  /** One line per reviewer on a panel: who, what they said, how many findings. Labels and counts only, so it may go into run events. */
  verdicts?: ReviewerVerdict[];
  /** A reviewer's agent program could not be launched (missing, or refused by the spending limit), so no review happened. */
  notStarted?: true;
}

export interface ReviewerVerdict {
  reviewer: string;
  approved: boolean;
  findings: number;
}

/** Where a reviewer that runs an agent does its work. Score-based review ignores it. */
export interface ReviewContext {
  workspacePath: string;
  agentName: string;
  /** Failures seen before in this repo; an agent reviewer checks the change does not repeat them. */
  pitfalls?: readonly string[];
  onOutput?: () => void;
  signal?: AbortSignal;
}

export type FailureClassifier = (errorLog: string) => Promise<RepairTier>;
export type ReviewGate = (diff: string, acceptanceCriteria: string, context?: ReviewContext) => Promise<ReviewResult>;

export interface ReviewThresholds {
  approve: number;
  flaw: number;
}

const REPAIR_TIERS = ['low_fix', 'high_fix', 'unfixable'] as const;
/**
 * Byte budget for the diff the reviewer sees. A normal change of about 170 lines is 5,000 to 8,000 bytes, so this leaves
 * room to read it whole. A larger diff keeps its head and its tail, since a risky change can sit at the end.
 */
export const DIFF_EXCERPT_BYTES = 20_000;

/** Blank lines are ignored so a correct edit is not rejected for one extra line break. */
export const REVIEW_SATISFIES_QUESTION = 'Does the diff do what the acceptance criteria ask, and nothing else that matters? Ignore blank lines, whitespace and line breaks. Answer no if it changes a file the criteria do not need, edits different text than asked, or weakens or removes a test.';

/** Appended to the feedback, and so to the PR body, when the reviewer saw only part of the diff. */
export const PARTIAL_DIFF_NOTE = 'The review gate saw a partial diff (head and tail only); review the middle by hand.';

export function createFailureClassifier(decision: DecisionPort, logger: Logger): FailureClassifier {
  return async (errorLog) => {
    try {
      const result = await decision.decide({
        task: 'repair_tier',
        state: { error_snippet: errorLog },
        questions: {
          repair_tier: {
            type: 'choice',
            instructions: 'Classify the test failure and the repair tier it needs',
            options: {
              low_fix: 'Missing imports, linting, typos, simple syntax errors, or single-line assertions',
              high_fix: 'Complex logic mismatch, state management bugs, async race conditions, or architecture errors',
              unfixable: 'Infrastructure crashes, missing environment secrets, or OS permission errors',
            },
          },
        },
      });
      return choiceOf(result, 'repair_tier', REPAIR_TIERS);
    } catch (error) {
      if (!(error instanceof DecisionUnavailableError)) throw error;
      logger.warn({ reason: error.message }, 'failure classification unavailable; using high tier');
      return 'high_fix';
    }
  };
}

/** The keyword adapter cannot judge criteria, so its approvals are marked for full human review in the PR. */
export function createReviewGate(decision: DecisionPort, thresholds: ReviewThresholds, logger: Logger): ReviewGate {
  return async (diff, acceptanceCriteria) => {
    const excerpt = headTail(diff, DIFF_EXCERPT_BYTES);
    const partialNote = excerpt === diff ? '' : ` ${PARTIAL_DIFF_NOTE}`;
    try {
      const result = await decision.decide({
        task: 'review',
        state: { acceptance_criteria: acceptanceCriteria, diff: excerpt },
        questions: {
          satisfies_criteria: { type: 'yesNo', instructions: REVIEW_SATISFIES_QUESTION },
          has_critical_flaws: { type: 'yesNo', instructions: 'Does the diff contain security leaks, hardcoded credentials, or dangerous operations?' },
        },
      });
      const satisfies = probabilityOf(result, 'satisfies_criteria');
      const flawRisk = probabilityOf(result, 'has_critical_flaws');
      return {
        approved: satisfies > thresholds.approve && flawRisk < thresholds.flaw,
        feedback: `Criteria match ${(satisfies * 100).toFixed(1)}%, flaw risk ${(flawRisk * 100).toFixed(1)}%.${partialNote}`,
        provider: result.provider,
      };
    } catch (error) {
      if (!(error instanceof DecisionUnavailableError)) throw error;
      logger.warn({ reason: error.message }, 'review gate unavailable; rejecting');
      return { approved: false, feedback: 'Review gate unavailable.', provider: 'none' };
    }
  };
}
