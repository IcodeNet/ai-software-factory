import { createHash } from 'node:crypto';
import type { SteeringNote } from '../workflows/run-registry';
import { redactText } from '../events/redact';
import { headTail } from '../lib/truncate';
import { PersonaPolicyError } from '../personas/guard';
import type { AgentRequest, AgentRunResult, AgentRunnerPort } from '../ports/agent-runner';
import type { HookPoint } from '../ports/hook';
import type { ReviewFinding } from '../ports/reviewer';
import type { DistilInput } from '../memory/reflector';
import type { FailureClassifier, RepairTier, ReviewerVerdict, ReviewGate, ReviewResult } from './review';
import type { Verifier } from './verify';
import type { Logger } from '../logging/logger';
import { untrustedBlock } from '../lib/untrusted-text';

/** How much of a failed check's output goes in the log: the end, where the failing assertion is. Equal to the masking cap, so the cap never cuts the end off. */
const FAILURE_LOG_CHARS = 500;

export interface EngineDeps {
  launchAgent: AgentRunnerPort;
  verify: Verifier;
  classifyFailure: FailureClassifier;
  review: ReviewGate;
  diff: (workspacePath: string) => Promise<string>;
  distil: (input: DistilInput) => Promise<unknown>;
  logger: Logger;
  /** Lessons whose failure looks like this one. Unset means repairs get no lessons. */
  recallLessons?: (failureText: string) => readonly { remedy: string; failureReason: string }[];
  /** Notes a person sent to this run while it works; read once per repair, so each note reaches one prompt. */
  steering?: () => readonly SteeringNote[];
}

export interface RetryContext {
  ticketId: string;
  acceptanceCriteria: string;
  workspacePath: string;
  agentName: string;
  maxAttempts: number;
  /** Persona for repair and refinement runs, passed through to the agent request. */
  persona?: string;
  /** Stop healing when two failures in a row have the same fingerprint. Off unless set. */
  stopOnNoProgress?: boolean;
  /** Id of the agent session the first edit started. Repairs and refinements continue it instead of starting cold. */
  agentSessionId?: string;
}

export type LoopOutcome =
  | { success: true; attempts: number; reviewFeedback: string; reviewProvider: string; healed: boolean }
  | { success: false; attempts: number; reason: string };

export const MAX_ATTEMPTS_CAP = 3;

const REPAIR_TIER: Record<Exclude<RepairTier, 'unfixable'>, 'low' | 'high'> = {
  low_fix: 'low',
  high_fix: 'high',
};

/** Byte budget for the failure log inside a repair prompt; the head and the tail both survive a cut. */
export const REPAIR_LOG_BYTES = 2500;

/** Failure text used to search the lessons: the tail, where the error usually is, and short enough for a full-text query. */
const LESSON_QUERY_CHARS = 400;

export function repairPrompt(errorLog: string, lessons: readonly { remedy: string; failureReason: string }[] = []): string {
  return [
    'The tests or build failed in this working tree. Fix the cause.',
    'Failure output (head and tail):',
    headTail(errorLog, REPAIR_LOG_BYTES),
    'Constraints: change only the files needed, keep existing tests, do not weaken assertions.',
    ...(lessons.length === 0 ? [] : ['Fixes that worked for a failure like this before:', untrustedBlock('lessons from earlier runs', lessons.map((lesson) => `- ${lesson.remedy} (seen before: ${lesson.failureReason})`).join('\n'))]),
  ].join('\n');
}

/** Appends a person's notes to a repair prompt; they are marked as from a person so the agent weighs them as guidance. */
export function withSteering(prompt: string, notes: readonly SteeringNote[]): string {
  if (notes.length === 0) return prompt;
  return [prompt, 'A person watching this ticket sent these notes. Follow them unless they conflict with the constraints above:', ...notes.map((note) => `- ${note.who}: ${note.text}`)].join('\n');
}

/** The prompt for a repair that answers a pull request's checks and reviewers; the text is the reader's own summary, not raw CI output. */
export function pullRequestFeedbackPrompt(summary: string): string {
  return [
    'This change already has an open pull request, and it needs more work.',
    `What is wrong: ${headTail(summary, REPAIR_LOG_BYTES)}`,
    'Fix the cause in this working tree. Constraints: change only the files needed, keep existing tests, do not weaken assertions.',
  ].join('\n');
}

/** Byte budget for the findings list inside a refinement prompt. */
export const FINDINGS_PROMPT_BYTES = 2500;

function findingsBlock(findings: readonly ReviewFinding[] | undefined): string[] {
  if (findings === undefined || findings.length === 0) return [];
  return ['Findings to fix:', untrustedBlock('reviewer findings', headTail(findings.map((finding) => `- ${finding.file}: ${finding.note}`).join('\n'), FINDINGS_PROMPT_BYTES))];
}

export function refinementPrompt(acceptanceCriteria: string, feedback: string, findings?: readonly ReviewFinding[]): string {
  return [
    'The review gate rejected the change: it does not yet satisfy the acceptance criteria.',
    `Acceptance criteria:\n${untrustedBlock('acceptance criteria', acceptanceCriteria)}`,
    `Reviewer feedback:\n${untrustedBlock('reviewer findings', feedback)}`,
    ...findingsBlock(findings),
    'Revise the change. Keep the tests green and remove unrelated edits.',
  ].join('\n');
}

export function clampMaxAttempts(requested: number): number {
  return Math.min(Math.max(requested, 1), MAX_ATTEMPTS_CAP);
}

/** Carried across the attempts of one ticket: a pass after a recorded failure counts as self-healed. */
export interface AttemptState {
  lastTestFailure: string;
  /** Fingerprint of the last failed verification, for the no-progress stop. */
  lastFailureFingerprint?: string;
  /** True once two failures in a row had the same fingerprint, whether or not the no-progress stop is on. */
  sawRepeatedFailure?: boolean;
}

/** The ESC byte is built from its code so the regex holds no literal control character. */
const ANSI_COLOUR = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** Parts of test output that change between identical failures: colours, clock times, durations and object ids. */
const VOLATILE_OUTPUT: readonly RegExp[] = [ANSI_COLOUR, /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(\.\d+)?Z?/g, /\b\d+(\.\d+)?\s?(ms|s)\b/g, /\b[0-9a-f]{7,}\b/gi];

/** Normalises the volatile parts of a verify failure and hashes the rest, so two runs that failed the same way match. */
export function failureFingerprint(output: string): string {
  const normalised = VOLATILE_OUTPUT.reduce((text, pattern) => text.replace(pattern, ' '), output).replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalised).digest('hex').slice(0, 16);
}

/**
 * Turns a non-ok agent run into the attempt result that stops the step. A policy refusal is raised as
 * `PersonaPolicyError`, as before: quarantine would push the out-of-policy edit, and a push to a protected path such
 * as a CI file can run code.
 */
export function agentRunFailure(result: AgentRunResult, persona: string | undefined): { status: 'retry' | 'stopped'; reason: string } | undefined {
  if (result.status === 'ok') return undefined;
  if (result.status === 'policy_refused') throw new PersonaPolicyError(persona ?? 'unknown', result.reason);
  if (result.status === 'failed' && result.retryable) return { status: 'retry', reason: `agent run failed: ${result.reason}` };
  return { status: 'stopped', reason: `agent run ${result.status === 'timed_out' ? 'timed out' : 'failed'}: ${result.reason}` };
}

export type AttemptHookPoint = Extract<HookPoint, 'afterVerify' | 'beforeReview' | 'beforeAgentRun'>;

/** Lets a workflow step raise hook points mid-attempt; a block ends the attempt with no retry. */
export type AttemptHook = (point: AttemptHookPoint, diff?: string) => Promise<{ blocked: false } | { blocked: true; reason: string }>;

/** What one review said, for the run event: the gate, its decision and, on a panel, one line per reviewer. Labels and counts only. */
export interface ReviewScore {
  provider: string;
  approved: boolean;
  verdicts?: ReviewerVerdict[];
}

export type AttemptResult =
  | { status: 'approved'; diff: string; reviewFeedback: string; reviewProvider: string; healed: boolean; verifyOutput?: string; review?: ReviewScore }
  | { status: 'retry'; reason: string; review?: ReviewScore }
  | { status: 'unfixable'; reason: string }
  /** Retrying cannot help: the agent run failed for good, or healing made no progress. */
  | { status: 'stopped'; reason: string }
  | { status: 'blocked'; reason: string };

function scoreOf(review: ReviewResult): ReviewScore {
  return { provider: review.provider, approved: review.approved, ...(review.verdicts === undefined ? {} : { verdicts: review.verdicts }) };
}

/** Repairs continue the session the first edit started, when there is one. */
function resumedSession(context: RetryContext): Pick<AgentRequest, 'session'> {
  return context.agentSessionId === undefined ? {} : { session: { id: context.agentSessionId, resume: true } };
}

const NO_HOOK: AttemptHook = async () => ({ blocked: false });

/** An empty diff has nothing to review. The checks passed, so the ticket ends as "no changes were needed" instead of burning attempts on a gate that can only reject it. */
const NO_CHANGE_FEEDBACK = 'The agent made no change, so there was nothing to review.';

/**
 * One verify -> (heal | review) attempt. A failed attempt launches one repair or refinement agent run, except on
 * the last attempt, so the next attempt starts from the fixed tree.
 */
export async function runVerifyAttempt(context: RetryContext, deps: EngineDeps, attempt: number, state: AttemptState, hook: AttemptHook = NO_HOOK): Promise<AttemptResult> {
  const maxAttempts = clampMaxAttempts(context.maxAttempts);
  const isLastAttempt = attempt >= maxAttempts;
  const log = deps.logger.child({ ticketId: context.ticketId });
  log.info({ attempt, maxAttempts }, 'verification attempt');
  const verification = await deps.verify(context.workspacePath);

  if (verification.passed) {
    const diff = await deps.diff(context.workspacePath);
    const afterVerify = await hook('afterVerify', diff);
    if (afterVerify.blocked) return { status: 'blocked', reason: afterVerify.reason };
    const beforeReview = await hook('beforeReview', diff);
    if (beforeReview.blocked) return { status: 'blocked', reason: beforeReview.reason };
    if (diff.trim() === '') return { status: 'approved', diff, reviewFeedback: NO_CHANGE_FEEDBACK, reviewProvider: 'none', healed: false };
    const pitfalls = (deps.recallLessons?.(`${context.acceptanceCriteria} ${diff.slice(0, LESSON_QUERY_CHARS)}`) ?? []).map((lesson) => lesson.failureReason);
    const review = await deps.review(diff, context.acceptanceCriteria, { workspacePath: context.workspacePath, agentName: context.agentName, ...(pitfalls.length === 0 ? {} : { pitfalls }) });
    if (review.approved) {
      const healed = state.lastTestFailure !== '';
      if (healed) {
        await deps.distil({ ticketId: context.ticketId, errorLog: state.lastTestFailure, resolvedDiff: diff, category: 'test_failure_self_healed' });
      }
      return { status: 'approved', diff, reviewFeedback: review.feedback, reviewProvider: review.provider, healed, verifyOutput: verification.output, review: scoreOf(review) };
    }
    const reason = `review gate rejected the change: ${review.feedback}`;
    log.warn({ attempt, provider: review.provider, feedback: review.feedback }, 'review gate rejected the change');
    if (isLastAttempt) return { status: 'retry', reason, review: scoreOf(review) };
    const beforeRefine = await hook('beforeAgentRun');
    if (beforeRefine.blocked) return { status: 'blocked', reason: beforeRefine.reason };
    const refined = await deps.launchAgent({ agentName: context.agentName, taskInstruction: withSteering(refinementPrompt(context.acceptanceCriteria, review.feedback, review.findings), deps.steering?.() ?? []), workspacePath: context.workspacePath, tier: 'high', role: 'repair', persona: context.persona, ...resumedSession(context) });
    const refineFailure = agentRunFailure(refined, context.persona);
    return refineFailure === undefined ? { status: 'retry', reason, review: scoreOf(review) } : refineFailure;
  }

  const fingerprint = failureFingerprint(verification.output);
  const isRepeat = state.lastFailureFingerprint === fingerprint;
  state.lastTestFailure = verification.output;
  state.lastFailureFingerprint = fingerprint;
  if (isRepeat) state.sawRepeatedFailure = true;
  const afterFailedVerify = await hook('afterVerify');
  if (afterFailedVerify.blocked) return { status: 'blocked', reason: afterFailedVerify.reason };
  if (context.stopOnNoProgress && isRepeat) {
    log.warn({ attempt, fingerprint }, 'healing made no progress; stopping');
    return { status: 'stopped', reason: `no progress: verification failed the same way twice in a row (fingerprint ${fingerprint})` };
  }
  const tier = await deps.classifyFailure(verification.output);
  log.warn({ attempt, tier, failure: redactText(verification.output.slice(-FAILURE_LOG_CHARS)) }, 'verification failed');
  if (tier === 'unfixable') return { status: 'unfixable', reason: 'verification failure classified as unfixable' };
  const reason = `verification still failing after ${attempt} attempt(s)`;
  if (isLastAttempt) return { status: 'retry', reason };
  const beforeRepair = await hook('beforeAgentRun');
  if (beforeRepair.blocked) return { status: 'blocked', reason: beforeRepair.reason };
  const repaired = await deps.launchAgent({ agentName: context.agentName, taskInstruction: withSteering(repairPrompt(verification.output, deps.recallLessons?.(verification.output.slice(-LESSON_QUERY_CHARS)) ?? []), deps.steering?.() ?? []), workspacePath: context.workspacePath, tier: REPAIR_TIER[tier], role: 'repair', persona: context.persona, ...resumedSession(context) });
  return agentRunFailure(repaired, context.persona) ?? { status: 'retry', reason };
}

/**
 * Verify -> (heal | review) loop for callers outside a workflow. The `ticket-to-pr` workflow runs the same attempt
 * under the workflow engine's attempt cap instead. The caller quarantines the branch when this returns success=false.
 */
export async function executeWithRetryLoop(context: RetryContext, deps: EngineDeps): Promise<LoopOutcome> {
  const maxAttempts = clampMaxAttempts(context.maxAttempts);
  const state: AttemptState = { lastTestFailure: '' };
  let lastReason = 'no attempts were made';

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const result = await runVerifyAttempt(context, deps, attempt, state);
    if (result.status === 'approved') {
      return { success: true, attempts: attempt, reviewFeedback: result.reviewFeedback, reviewProvider: result.reviewProvider, healed: result.healed };
    }
    if (result.status !== 'retry') return { success: false, attempts: attempt, reason: result.reason };
    lastReason = result.reason;
  }

  return { success: false, attempts: maxAttempts, reason: lastReason };
}
