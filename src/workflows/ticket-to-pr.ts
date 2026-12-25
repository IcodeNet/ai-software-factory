import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { redactText } from '../events/redact';
import { attemptsForTicket } from '../gateway/attempt-request';
import { passagesAsResources, readResources, resourcesSection, wantsRetrieved, type RetrievedPassage } from './agent-resources';
import { classifyStop, type Fault } from '../fault/taxonomy';
import { z } from 'zod';
import type { HookRunner } from '../hooks/runner';
import type { Episode, MemoryStore } from '../memory/sqlite-store';
import type { AgentRunnerPort, AgentUsage } from '../ports/agent-runner';
import type { PersonaRegistry } from '../ports/persona';
import type { Workflow } from '../ports/workflow';
import type { WorkEvent } from '../ports/work-event';
import type { PullRequestOpener } from '../vcs/pull-request';
import { agentRunFailure, clampMaxAttempts, pullRequestFeedbackPrompt, runVerifyAttempt, type AttemptState, type EngineDeps, type LoopOutcome, type RetryContext, type ReviewScore } from '../gateway/engine';
import type { TriageResult } from '../gateway/triage';
import type { WorkItem } from '../ports/work-item';
import type { Verifier } from '../gateway/verify';
import type { Logger } from '../logging/logger';
import type { EventSink } from '../ports/run-event';
import { changeRiskNote, measureChangeRisk, type ChangeRisk } from '../change-risk/measure';
import type { ChangeRiskMode } from '../change-risk/modes';
import { ticketSlug } from '../lib/ticket-slug';
import type { PrTemplate } from '../pr-templates/loader';
import { renderProvenanceBlock, type RunProvenance } from '../pr-templates/provenance';
import { renderPrTemplate } from '../pr-templates/render';
import { runWorkflow, type RunResult } from './engine';
import type { RunRegistry } from './run-registry';
import type { EngineStepResult, QuarantineRequest, StepContext, WorkflowRuntime } from './types';
import { untrustedBlock } from '../lib/untrusted-text';
import { PENDING_STATES } from '../gate/types';
import { openPlanGate, PLAN_STEP, planFromPrevious, planSection, runPlanStep, type PlanOptions, type WorkPlan } from './plan-stage';

export interface Workspace {
  create(workspacePath: string, branchName: string): Promise<void>;
  /** A worktree on `branchName` that starts from an existing remote branch, such as a quarantine branch a person has fixed. Throws when that branch is not on the remote. */
  createFromBranch(workspacePath: string, branchName: string, fromRemoteBranch: string): Promise<void>;
  /** A detached checkout of the base branch for the plan stage; returns its commit. Optional, so a workspace without it cannot plan. */
  createReadOnly?(workspacePath: string): Promise<string>;
  /** Files changed or added in that checkout since `head`, and a moved HEAD. Required with `createReadOnly`. */
  readOnlyChanges?(workspacePath: string, head: string): Promise<string[]>;
  /** The base and head commit ids of the work, for the pull request's provenance. Optional: without it those fields read "not recorded". */
  commitIds?(workspacePath: string): Promise<{ base: string; head: string }>;
  diffAgainstBase(workspacePath: string): Promise<string>;
  commitAll(workspacePath: string, message: string): Promise<boolean>;
  push(workspacePath: string, localBranch: string, remoteBranch: string): Promise<void>;
  remove(workspacePath: string): Promise<void>;
}

export interface PipelineDeps extends Omit<EngineDeps, 'diff'> {
  triage: (item: WorkItem) => Promise<TriageResult>;
  memory: Pick<MemoryStore, 'retrieveRelevantMemories'> & Partial<Pick<MemoryStore, 'markHelped' | 'markMissed'>>;
  workspace: Workspace;
  workspacePathFor: (ticketId: string) => string;
  /** undefined when VCS_PROVIDER=none: the branch is pushed and the run stops there. */
  openPullRequest?: PullRequestOpener;
  launchAgent: AgentRunnerPort;
  maxAttempts: number;
  /** Pipeline hooks; none means the run behaves exactly as it did before hooks existed. */
  hooks?: HookRunner;
  /** When given, every persona the workflow names must be registered. */
  personas?: Pick<PersonaRegistry, 'get'>;
  /** Idle limit for the verify step. Off by default: agent runs already have their own timeout. */
  verifyIdleTimeoutMs?: number;
  /** Idle limit for the agent steps (implement and verify); agent output counts as progress. Unset or 0 is off. */
  agentIdleTimeoutMs?: number;
  /** Stop healing when two failures in a row match; see `failureFingerprint`. */
  stopOnNoProgress?: boolean;
  /** Repairs continue the session of the first edit. Only valid when one runner that names its sessions does both. */
  reuseAgentSession?: boolean;
  /** Run-event stream; leaving it out turns the stream off. */
  events?: EventSink;
  /** Live runs a person can stop. Leaving it out means runs can not be stopped. */
  registry?: RunRegistry;
  /** Runs once in the new worktree before the first agent run. A failure quarantines the ticket and uses no attempts. Unset means no prepare step. */
  prepare?: Verifier;
  /** Runs the verify commands once on the untouched worktree, after prepare. A failure holds the ticket and no agent runs. Unset means no baseline check. */
  baselineCheck?: Verifier;
  /** Repo files the factory puts in front of the first agent run (AGENT_RESOURCES). Empty or unset sends none. */
  agentResources?: readonly string[];
  /** Searches the doc index for the ticket text. Used only when the implement persona lists `retrieved` in its inputs. */
  retrieveDocs?: (text: string, signal?: AbortSignal) => Promise<RetrievedPassage[]>;
  /** Runs once in the worktree after the commit and before the push. A failure quarantines the ticket with its output and pushes nothing. Unset means no delivery check. */
  deliveryCheck?: Verifier;
  /** Measures the size and risk of the finished change; unset means `off`. */
  changeRiskMode?: ChangeRiskMode;
  /** Path prefixes that count as protected when measuring a change. */
  protectedPrefixes?: readonly string[];
  /** Runs a second, blind agent's tests against the finished change for a one-line PR note; never blocks or repairs. Unset means off. */
  blindTests?: (item: WorkItem, workspacePath: string) => Promise<{ note: string }>;
  /** Replaces the built-in PR body with a loaded company template, filling its `{{token}}` placeholders. Unset means the built-in body. */
  prTemplate?: PrTemplate;
  /** The factory definition name or prompt version in use, shown in the pull request's provenance. Unset reads "not recorded". */
  configVersion?: string;
  /** The clock for the provenance times; tests pass their own. */
  now?: () => Date;
}

export type TicketOutcome =
  | { status: 'ignored'; ticketId: string; needsHuman: boolean }
  | { status: 'pr_created'; ticketId: string; attempts: number; pullRequest: string }
  | { status: 'branch_pushed'; ticketId: string; attempts: number; branch: string }
  | { status: 'quarantined'; ticketId: string; attempts: number; branch: string; reason: string; fault: Fault }
  | { status: 'no_changes'; ticketId: string }
  /** A hook stopped the run. `branch` is set when there was work to keep. */
  | { status: 'blocked'; ticketId: string; stepId: string; reason: string; fault: Fault; branch?: string }
  /** The plan waits for a person at gate `gateId`; no branch or worktree exists yet (ADR 0130). */
  | { status: 'awaiting_review'; ticketId: string; gateId: string };

export const TICKET_TO_PR_ID = 'ticket-to-pr';

/** The definition the engine runs. Heal and review happen inside `verify`, because each attempt is one verification run. */
export const ticketToPrWorkflow: Workflow = {
  id: TICKET_TO_PR_ID,
  trigger: { kinds: ['ticket'] },
  steps: [
    { id: 'triage', persona: 'triager', hookPoints: ['beforeTriage', 'afterTriage'] },
    { id: 'recall', hookPoints: [] },
    { id: 'implement', persona: 'coder', hookPoints: ['beforeAgentRun'] },
    { id: 'verify', persona: 'fixer', hookPoints: ['afterVerify', 'beforeReview', 'beforeAgentRun'] },
    { id: 'dispatch', persona: 'release-writer', hookPoints: ['beforePullRequest'] },
  ],
};

/** The review of one verify try, on its run event, so the Dashboard can show who approved and who rejected. */
function reviewPayload(review: ReviewScore | undefined): { eventPayload?: Record<string, unknown> } {
  return review === undefined ? {} : { eventPayload: { review } };
}

/** The ticket-to-pr definition with the plan stage between recall and implement; only a run given `PlanOptions` uses it. */
export const ticketToPrWithPlanWorkflow: Workflow = {
  ...ticketToPrWorkflow,
  steps: ticketToPrWorkflow.steps.flatMap((step) => (step.id === 'implement' ? [PLAN_STEP, step] : [step])),
};

/** The persona a step names, so the agent request carries the same id the engine checked at start. */
export function stepPersona(stepId: string): string | undefined {
  return ticketToPrWorkflow.steps.find((step) => step.id === stepId)?.persona;
}

export const WORK_ITEM_SOURCE = 'work-item';

/** `origin` is the ticket's tracker address; a resumed run keeps it so its result is posted back on the ticket. */
const workItemSchema = z.object({ id: z.string(), title: z.string(), description: z.string(), acceptanceCriteria: z.string(), origin: z.string().max(2000).optional() });

/** The parsed work item rides in `raw`; hooks and models get the redacted view without it. */
export function workEventFromItem(item: WorkItem, receivedAt: Date = new Date()): WorkEvent {
  return {
    id: item.id,
    kind: 'ticket',
    source: WORK_ITEM_SOURCE,
    receivedAt: receivedAt.toISOString(),
    title: item.title,
    body: item.description,
    links: [],
    fingerprint: `${WORK_ITEM_SOURCE}:${item.id}`,
    correlationId: item.id,
    hops: 0,
    revision: 0,
    raw: item,
  };
}

/** Falls back to the event's own text when `raw` is not a work item, for events from other sources. */
export function workItemFromEvent(event: WorkEvent): WorkItem {
  return workItemFromStored(event.raw, event);
}

/**
 * A resumed run gets its event without `raw`. Once build step 3 of ADR 0130 stores a masked copy of the ticket with
 * the plan gate's pause, a resumed run gets its ticket from that copy. Without a valid copy it falls back to the
 * event's title and body, and the acceptance criteria are lost.
 */
export function workItemFromStored(stored: unknown, event: WorkEvent): WorkItem {
  const parsed = workItemSchema.safeParse(stored);
  if (parsed.success) return parsed.data;
  return { id: event.id, title: event.title, description: event.body, acceptanceCriteria: '' };
}

const triageOutputSchema = z.object({ routing: z.enum(['low', 'high', 'skip']) });

const recallOutputSchema = z.object({
  lessons: z.array(z.object({ id: z.string(), category: z.string(), triggerSignature: z.string(), contextSummary: z.string(), failureReason: z.string(), remedy: z.string(), timestamp: z.string().optional() })),
});

/** A stored output that is there but unreadable is worth a warning: the run goes on with tier low or no lessons. Values are never logged. */
function warnUnreadable(log: Pick<Logger, 'warn'> | undefined, stepId: string, value: unknown): void {
  if (value !== undefined) log?.warn({ stepId }, 'an earlier step output could not be read; using the default');
}

/** The model tier `implement` asks for, from the triage step's output; a resume seeds that output from storage. */
export function tierFromPrevious(previous: Readonly<Record<string, unknown>>, log?: Pick<Logger, 'warn'>): 'high' | 'low' {
  const parsed = triageOutputSchema.safeParse(previous['triage']);
  if (!parsed.success) warnUnreadable(log, 'triage', previous['triage']);
  return parsed.success && parsed.data.routing === 'high' ? 'high' : 'low';
}

/** The lessons the recall step found; a resume seeds that output from storage. */
export function lessonsFromPrevious(previous: Readonly<Record<string, unknown>>, log?: Pick<Logger, 'warn'>): Episode[] {
  const parsed = recallOutputSchema.safeParse(previous['recall']);
  if (!parsed.success) warnUnreadable(log, 'recall', previous['recall']);
  return parsed.success ? parsed.data.lessons : [];
}

export function branchNames(ticketId: string): { work: string; quarantine: string } {
  const slug = ticketSlug(ticketId);
  return { work: `ai-factory/${slug}`, quarantine: `quarantine/${slug}` };
}

export function lessonsSection(lessons: Episode[]): string {
  if (lessons.length === 0) return '';
  const lines = lessons.map((lesson) => `- ${lesson.remedy} (seen before: ${lesson.failureReason})`);
  return `\nLessons from earlier runs in this repository:\n${untrustedBlock('lessons from earlier runs', lines.join('\n'))}`;
}

export function initialPrompt(item: WorkItem, lessons: Episode[], context = ''): string {
  const requirements = item.acceptanceCriteria || item.description;
  return [
    untrustedBlock('ticket', `Ticket ${item.id}: ${item.title}\nRequirements:\n${requirements}`),
    'Change only what the ticket needs. Add or change a test only when the ticket asks for one or the change needs one. Do not edit any file the ticket does not need.',
    lessonsSection(lessons),
    context,
  ]
    .filter((part) => part.length > 0)
    .join('\n');
}

/** A failed git lookup must not stop the pull request: the commit fields then read "not recorded". */
async function commitIdsOrUndefined(deps: PipelineDeps, workspacePath: string, log: Pick<Logger, 'warn'>): Promise<{ base: string; head: string } | undefined> {
  if (deps.workspace.commitIds === undefined) return undefined;
  try {
    return await deps.workspace.commitIds(workspacePath);
  } catch (error) {
    log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'commit ids not read; provenance will not record them');
    return undefined;
  }
}

/** Independent tests never block or repair a ticket (option B); a crash in the blind run or its agent must not take the PR down with it. */
async function runBlindTestsIfEnabled(deps: PipelineDeps, item: WorkItem, workspacePath: string, log: Pick<Logger, 'warn'>): Promise<string | undefined> {
  if (!deps.blindTests) return undefined;
  try {
    return (await deps.blindTests(item, workspacePath)).note;
  } catch (error) {
    log.warn({ ticketId: item.id, reason: error instanceof Error ? error.message : 'unknown' }, 'independent tests crashed; continuing without a note');
    return undefined;
  }
}

/** The keyword adapter cannot judge acceptance criteria, so its approvals ask for a full human review. */
export function pullRequestBody(item: WorkItem, outcome: Extract<LoopOutcome, { success: true }>, annotations: readonly string[] = [], risk?: ChangeRisk, blindTestNote?: string, template?: PrTemplate, evidence = '', provenance?: RunProvenance): string {
  const reviewNote = outcome.reviewProvider === 'keyword' ? '\n\n> The review gate ran rule-based checks only. A human must review this change in full.' : '';
  const hookNotes = annotations.length === 0 ? '' : `\n\nHook notes:\n${annotations.map((note) => `- ${note}`).join('\n')}`;
  const riskNote = risk === undefined ? '' : `\n\n${changeRiskNote(risk)}`;
  const blindTestLine = blindTestNote === undefined ? '' : `\n\n> ${blindTestNote}`;
  const provenanceSection = provenance === undefined ? '' : `\n\n${renderProvenanceBlock(provenance)}\n`;
  if (template !== undefined) {
    return renderPrTemplate(template, {
      ticketId: item.id,
      title: item.title,
      attempts: outcome.attempts,
      healed: outcome.healed,
      reviewProvider: outcome.reviewProvider,
      reviewFeedback: outcome.reviewFeedback,
      reviewNote,
      riskNote,
      hookNotes,
      blindTestNote: blindTestLine,
    }) + evidence + provenanceSection;
  }
  return (
    [
      `Automated change for ${item.id}.`,
      '',
      `- Verification attempts: ${outcome.attempts}`,
      `- Self-healed: ${outcome.healed ? 'yes' : 'no'}`,
      `- Review gate (${outcome.reviewProvider}): ${outcome.reviewFeedback}`,
    ].join('\n') +
    reviewNote +
    riskNote +
    hookNotes +
    blindTestLine +
    evidence +
    provenanceSection
  );
}

type VerifyOutput = Extract<LoopOutcome, { success: true }>;

/**
 * Run state shared by the steps of one run. A fresh runtime is built per ticket, so nothing leaks between runs.
 * `implement` reads triage and recall from earlier step outputs, not from here, so a resumed run that skips those
 * steps still gets them; `lessons` keeps what implement used once setup passed, for marking them helped or missed at the end.
 */
interface RunState {
  triage?: TriageResult;
  lessons: Episode[];
  workspaceCreated: boolean;
  verified?: VerifyOutput;
  /** Hash of the diff the review gate approved; dispatch pushes only that exact change. */
  approvedDiffHash?: string;
  /** The tail of the check output that passed for the approved diff, redacted; it goes in the PR body as evidence. */
  passingCheck?: string;
  attemptsUsed: number;
  /** An agent program (coder, repair or reviewer) could not be launched, or the spending limit refused it; set for the whole run. */
  agentNotStarted?: boolean;
  /** What the coding agent reported using, from its latest implement or repair run; the pull request names it. */
  agentUsage?: AgentUsage;
  /** When the run's first step began, as the provenance start time. */
  startedAt?: Date;
}

function diffHash(diff: string): string {
  return createHash('sha256').update(diff).digest('hex');
}

/** Enough of the check output to show which checks passed, short enough to read in a PR body. */
const EVIDENCE_LINES = 15;

/** What the checks printed when they passed, tied to the exact diff by its hash, so "it passes" is shown, not claimed. */
export function evidenceSection(passingCheck: string | undefined, approvedDiffHash: string | undefined): string {
  if (passingCheck === undefined || approvedDiffHash === undefined) return '';
  return `\n\nChecks that passed on this exact change (diff sha256 ${approvedDiffHash.slice(0, 12)}):\n\n\`\`\`\n${passingCheck.replaceAll('```', "'''")}\n\`\`\`\n`;
}

/** A resumed run worked from the masked ticket, so its pull request says so (ADR 0130). */
export function resumedNote(gateId: string | undefined): string {
  return gateId === undefined ? '' : `\n\n> This run resumed after a person approved its plan at gate ${gateId}. It worked from the stored ticket text, in which values that look like secrets or email addresses are masked.\n`;
}

export const REVIEWED_CHANGE_MOVED = 'the change to push is not the change the review approved';

function blockedBy(gate: { blocked: true; reason: string }): EngineStepResult {
  return { status: 'blocked', reason: gate.reason };
}

/** Wraps each dependency so finishing any call, and every chunk an agent prints, counts as progress for the idle timer. */
function withHeartbeat(deps: EngineDeps, heartbeat: () => void, signal?: AbortSignal): EngineDeps {
  const beat = <A extends unknown[], R>(fn: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    heartbeat();
    const result = await fn(...args);
    heartbeat();
    return result;
  };
  const launchAgent: AgentRunnerPort = (request) => deps.launchAgent({ ...request, onOutput: heartbeat, signal });
  return { ...deps, launchAgent: beat(launchAgent), verify: beat(deps.verify), classifyFailure: beat(deps.classifyFailure), review: beat((diff, criteria, reviewContext) => deps.review(diff, criteria, reviewContext === undefined ? undefined : { ...reviewContext, onOutput: heartbeat, signal })), diff: beat(deps.diff), distil: beat(deps.distil) };
}

/**
 * The verify step's limit is the shorter of the two settings that apply to it, since it runs both checks and agent
 * repairs. 0 means off, as for AGENT_IDLE_TIMEOUT_MS.
 */
export function stepIdleTimeouts(verifyIdleMs: number | undefined, agentIdleMs: number | undefined): Record<string, number> | undefined {
  const agent = agentIdleMs !== undefined && agentIdleMs > 0 ? agentIdleMs : undefined;
  const verifyLimits = [verifyIdleMs, agent].filter((limit): limit is number => limit !== undefined);
  if (verifyLimits.length === 0) return undefined;
  return { ...(agent === undefined ? {} : { implement: agent }), verify: Math.min(...verifyLimits) };
}

/** The planner is an agent run, so it gets the same idle limit as implement. */
function withPlanIdle(limits: Record<string, number> | undefined, planOn: boolean): Record<string, number> | undefined {
  const agent = limits?.['implement'];
  return planOn && agent !== undefined ? { ...limits, plan: agent } : limits;
}

export interface TicketToPrRun {
  runtime: WorkflowRuntime<string | undefined>;
  /** Kept even when triage skips, because the ignored outcome reports `needsHuman`. */
  triageResult(): TriageResult | undefined;
}

/** Builds the runtime for one ticket: the step code, attempt caps, quarantine and cleanup. */
export interface TicketToPrRunOptions {
  /** Continue from this remote branch (a quarantine branch) instead of starting fresh: no triage call and no first agent run. Hooks, prepare, verify, review and dispatch all run as for a new ticket. */
  resumeFromBranch?: string;
  /** With `resumeFromBranch`: what is wrong with the open pull request. The first run is then one repair that answers it. */
  feedback?: string;
  /** The pull request already open for this branch. The push updates it and no second one is opened. */
  existingPullRequest?: string;
  /** Set when the run resumed after a person confirmed its plan at this gate; the pull request says so. */
  resumedAtGate?: string;
  /** Runs the plan stage before implement. Ignored with `resumeFromBranch`, where the code already exists. */
  plan?: PlanOptions;
}

/** Beside the ticket worktrees, in a `.plan` folder: a ticket folder name always starts with a letter or digit, so none can clash with it. */
export function planCheckoutPath(workspacePath: string): string {
  return path.join(path.dirname(workspacePath), '.plan', path.basename(workspacePath));
}

export function createTicketToPrRuntime(item: WorkItem, deps: PipelineDeps, options: TicketToPrRunOptions = {}): TicketToPrRun {
  const log = deps.logger.child({ ticketId: item.id });
  const branches = branchNames(item.id);
  const workspacePath = deps.workspacePathFor(item.id);
  const agentName = `agent-${ticketSlug(item.id)}`;
  const state: RunState = { lessons: [], workspaceCreated: false, attemptsUsed: 0 };
  const launchAgent: AgentRunnerPort = async (request) => {
    const result = await deps.launchAgent(request);
    if (result.status === 'failed' && result.notStarted === true) state.agentNotStarted = true;
    if (result.status === 'ok' && result.usage !== undefined && (request.role === undefined || request.role === 'implement' || request.role === 'repair')) state.agentUsage = result.usage;
    return result;
  };
  const review: EngineDeps['review'] = async (diff, criteria, context) => {
    const result = await deps.review(diff, criteria, context);
    if (result.notStarted === true) state.agentNotStarted = true;
    return result;
  };
  const engineDeps: EngineDeps = { ...deps, launchAgent, review, diff: (path) => deps.workspace.diffAgainstBase(path), recallLessons: (failureText) => deps.memory.retrieveRelevantMemories(failureText, 2) };
  const maxAttempts = attemptsForTicket(deps.maxAttempts, item.acceptanceCriteria, item.description);
  const retry: RetryContext = { ticketId: item.id, acceptanceCriteria: item.acceptanceCriteria || item.description, workspacePath, agentName, maxAttempts, persona: stepPersona('verify'), stopOnNoProgress: deps.stopOnNoProgress };
  const attemptState: AttemptState = { lastTestFailure: '' };
  const planOn = options.plan !== undefined && options.resumeFromBranch === undefined;

  const now = deps.now ?? (() => new Date());

  const triage = async (input: StepContext): Promise<EngineStepResult> => {
    state.startedAt ??= now();
    const before = await input.hook('beforeTriage');
    if (before.blocked) return blockedBy(before);
    if (options.resumeFromBranch !== undefined) {
      const afterResumedTriage = await input.hook('afterTriage');
      return afterResumedTriage.blocked ? blockedBy(afterResumedTriage) : { status: 'done', output: { resumed: true } };
    }
    const result = await deps.triage(item);
    state.triage = result;
    log.info({ routing: result.routing, provider: result.provider, confidence: result.confidence, needsHuman: result.needsHuman }, 'triage complete');
    if (result.routing === 'skip') return { status: 'skipped', reason: 'triage routed the ticket to skip' };
    const after = await input.hook('afterTriage');
    if (after.blocked) return blockedBy(after);
    return { status: 'done', output: result };
  };

  /** Only what the run holds: a missing commit, time or usage stays unset and prints as "not recorded". */
  const runProvenance = (runId: string, commits: { base: string; head: string } | undefined): RunProvenance => ({
    agent: state.agentUsage?.runner,
    model: state.agentUsage?.model,
    runId,
    ticket: item.id,
    baseSha: commits?.base,
    headSha: commits?.head,
    configVersion: deps.configVersion,
    startedAt: state.startedAt?.toISOString(),
    endedAt: now().toISOString(),
  });

  const recall = async (): Promise<EngineStepResult> => {
    return { status: 'done', output: { lessons: deps.memory.retrieveRelevantMemories(`${item.title} ${item.acceptanceCriteria || item.description}`, 2) } };
  };

  /** The checkout is gone before the gate opens, so a paused run holds no files. */
  const plan = async (input: StepContext): Promise<EngineStepResult> => {
    const waiting = options.plan?.gate === undefined ? undefined : await options.plan.gate.store.latestFor(TICKET_TO_PR_ID, PLAN_STEP.id, input.event.correlationId);
    // A recovered job runs again after its gate was saved; it waits at that gate rather than planning and opening a second one.
    const gateOptions = options.plan?.gate;
    // Confirmed but not finished resuming counts as waiting too, as in planStanding: the resume carries the ticket on.
    const confirmedUnfinished = waiting?.state === 'confirmed' && gateOptions?.resumeFinished !== undefined && !(await gateOptions.resumeFinished(waiting.id));
    if (waiting !== undefined && (PENDING_STATES.includes(waiting.state) || confirmedUnfinished)) {
      log.info({ gateId: waiting.id }, 'work plan already at its gate; reusing it');
      return { status: 'paused', gateId: waiting.id };
    }
    const planned = await runPlanStep(deps, { item, lessons: lessonsFromPrevious(input.previous, log), tier: tierFromPrevious(input.previous, log), agentName, planPath: planCheckoutPath(workspacePath), log, ...(options.plan?.feedback === undefined ? {} : { feedback: options.plan.feedback }) }, input);
    const gate = options.plan?.gate;
    if (planned.status !== 'done' || gate === undefined) return planned;
    // A run stopped or timed out while the checkout was removed has already ended, so it must leave no gate behind.
    if (input.signal?.aborted === true) return { status: 'failed', reason: 'the run was stopped before its plan gate opened', retryable: false };
    const paused = await openPlanGate(gate, { item, workflowId: TICKET_TO_PR_ID, plan: planned.output as WorkPlan, maxAttempts: options.plan?.maxAttempts ?? 1, log }, input);
    // A reject or an expiry while the notice was sent found no waiting row to end, so the run ends here instead.
    const ended = paused.status === 'paused' ? (await gate.store.get(paused.gateId))?.state : undefined;
    const round = ended === 'rejected' && paused.status === 'paused' ? (await gate.store.resumePoint(paused.gateId))?.plan : undefined;
    // With change requests left, the reject already queued a revision, so the ticket waits on it rather than ending.
    if (round !== undefined && round.revision < round.maxRevisions) return paused;
    if (ended === 'rejected' || ended === 'expired') return { status: 'failed', reason: `the plan was ${ended} at gate ${paused.status === 'paused' ? paused.gateId : ''} before the run paused`, retryable: false };
    return paused;
  };

  const implement = async (input: StepContext): Promise<EngineStepResult> => {
    if (options.resumeFromBranch === undefined) await deps.workspace.create(workspacePath, branches.work);
    else await deps.workspace.createFromBranch(workspacePath, branches.work, options.resumeFromBranch);
    state.workspaceCreated = true;
    if (deps.prepare !== undefined) {
      const prepared = await deps.prepare(workspacePath);
      if (!prepared.passed) return { status: 'failed', reason: `workspace preparation failed: ${prepared.output}`, retryable: false };
    }
    if (deps.baselineCheck !== undefined && options.resumeFromBranch === undefined) {
      const baseline = await deps.baselineCheck(workspacePath);
      if (!baseline.passed) return { status: 'failed', reason: `baseline check failed: ${baseline.output}`, retryable: false };
    }
    /** Kept only once setup has passed, so a failed prepare or a red baseline marks no lesson helped or missed. */
    state.lessons = lessonsFromPrevious(input.previous, log);
    const gate = await input.hook('beforeAgentRun');
    if (gate.blocked) return blockedBy(gate);
    if (options.resumeFromBranch !== undefined) {
      if (options.feedback === undefined) {
        log.info({ from: options.resumeFromBranch }, 'resumed from an existing branch; no first agent run');
        return { status: 'done', output: { agentName, resumedFrom: options.resumeFromBranch } };
      }
      const answered = await launchAgent({ agentName, taskInstruction: pullRequestFeedbackPrompt(options.feedback), workspacePath, tier: 'high', role: 'repair', persona: stepPersona('verify'), onOutput: input.heartbeat, signal: input.signal });
      const unanswered = agentRunFailure(answered, stepPersona('verify'));
      if (unanswered?.status === 'stopped') return { status: 'failed', reason: unanswered.reason, retryable: false };
      if (unanswered) return { status: 'failed', reason: unanswered.reason };
      return { status: 'done', output: { agentName, resumedFrom: options.resumeFromBranch, answeredFeedback: true } };
    }
    const tier = tierFromPrevious(input.previous, log);
    const persona = stepPersona('implement');
    const sessionId = deps.reuseAgentSession === true ? randomUUID() : undefined;
    const listed = readResources(workspacePath, deps.agentResources ?? []);
    const searched = deps.retrieveDocs !== undefined && wantsRetrieved(persona === undefined ? undefined : deps.personas?.get(persona)?.inputs) ? passagesAsResources(await deps.retrieveDocs(`${item.title} ${item.description}`, input.signal), listed) : [];
    const run = await launchAgent({ agentName, taskInstruction: initialPrompt(item, state.lessons, planSection(planFromPrevious(input.previous, log)) + resourcesSection([...listed, ...searched])), workspacePath, tier, role: 'implement', persona, onOutput: input.heartbeat, signal: input.signal, ...(sessionId === undefined ? {} : { session: { id: sessionId, resume: false } }) });
    const failure = agentRunFailure(run, persona);
    if (failure?.status === 'stopped') return { status: 'failed', reason: failure.reason, retryable: false };
    if (failure) return { status: 'failed', reason: failure.reason };
    if (sessionId !== undefined) retry.agentSessionId = sessionId;
    return { status: 'done', output: { agentName } };
  };

  const verify = async (input: StepContext): Promise<EngineStepResult> => {
    state.attemptsUsed = input.attempt;
    const result = await runVerifyAttempt(retry, withHeartbeat({ ...engineDeps, steering: input.steering }, input.heartbeat, input.signal), input.attempt, attemptState, (point, diff) => input.hook(point, { diff }));
    if (result.status === 'approved') {
      state.verified = { success: true, attempts: input.attempt, reviewFeedback: result.reviewFeedback, reviewProvider: result.reviewProvider, healed: result.healed };
      state.approvedDiffHash = diffHash(result.diff);
      if (result.verifyOutput !== undefined) state.passingCheck = redactText(result.verifyOutput.trim().split('\n').slice(-EVIDENCE_LINES).join('\n'));
      return { status: 'done', output: state.verified, ...reviewPayload(result.review) };
    }
    if (result.status === 'unfixable' || result.status === 'stopped') return { status: 'failed', reason: result.reason, retryable: false };
    if (result.status === 'blocked') return { status: 'blocked', reason: result.reason };
    return { status: 'failed', reason: result.reason, ...reviewPayload(result.review) };
  };

  const dispatch = async (input: StepContext): Promise<EngineStepResult> => {
    const verified = state.verified as VerifyOutput;
    const mode = deps.changeRiskMode ?? 'off';
    const risk = mode === 'off' ? undefined : measureChangeRisk({ diff: await deps.workspace.diffAgainstBase(workspacePath), protectedPrefixes: deps.protectedPrefixes ?? [], attempts: verified.attempts, maxAttempts: clampMaxAttempts(deps.maxAttempts), repeatedFailure: attemptState.sawRepeatedFailure === true });
    if (risk !== undefined) log.info({ tier: risk.tier, blast: risk.blast.tier, complexity: risk.complexity.tier, reasons: risk.reasons }, 'change risk measured');
    if (mode === 'hold' && risk?.tier === 'high') return { status: 'blocked', reason: `change risk is high: ${risk.reasons.join('; ')}` };
    if (deps.hooks?.has('beforePullRequest')) {
      const gate = await input.hook('beforePullRequest', { diff: await deps.workspace.diffAgainstBase(workspacePath) });
      if (gate.blocked) return blockedBy(gate);
    }
    const committed = await deps.workspace.commitAll(workspacePath, `feat(${item.id}): ${item.title}`);
    const alreadyCommitted = !committed && options.resumeFromBranch !== undefined && (await deps.workspace.diffAgainstBase(workspacePath)).trim() !== '';
    if (!committed && !alreadyCommitted) return { status: 'done', output: { status: 'no_changes', ticketId: item.id } satisfies TicketOutcome };
    if (deps.deliveryCheck !== undefined) {
      const checked = await deps.deliveryCheck(workspacePath);
      if (!checked.passed) return { status: 'failed', reason: `delivery check failed: ${checked.output}`, retryable: false };
    }
    const toPush = diffHash(await deps.workspace.diffAgainstBase(workspacePath));
    if (toPush !== state.approvedDiffHash) return { status: 'failed', reason: `${REVIEWED_CHANGE_MOVED}: a file changed after the review. Fix: find what edits files after verify (a delivery check command or a hook), then resume the ticket`, retryable: false };
    await deps.workspace.push(workspacePath, branches.work, branches.work);
    if (state.lessons.length > 0) deps.memory.markHelped?.(state.lessons.map((lesson) => lesson.id));
    if (options.existingPullRequest !== undefined) {
      log.info({ attempts: verified.attempts, branch: branches.work, pullRequest: options.existingPullRequest }, 'branch pushed to update the open pull request');
      return { status: 'done', output: { status: 'pr_created', ticketId: item.id, attempts: verified.attempts, pullRequest: options.existingPullRequest } satisfies TicketOutcome };
    }
    if (!deps.openPullRequest) {
      log.info({ attempts: verified.attempts, branch: branches.work }, 'branch pushed; no PR provider configured');
      return { status: 'done', output: { status: 'branch_pushed', ticketId: item.id, attempts: verified.attempts, branch: branches.work } satisfies TicketOutcome };
    }
    const blindTestNote = await runBlindTestsIfEnabled(deps, item, workspacePath, log);
    const provenance = await runProvenance(input.runId, await commitIdsOrUndefined(deps, workspacePath, log));
    const pullRequest = await deps.openPullRequest({ workspacePath, branchName: branches.work, title: `feat(${item.id}): ${item.title}`, body: pullRequestBody(item, verified, input.annotations(), risk, blindTestNote, deps.prTemplate, evidenceSection(state.passingCheck, state.approvedDiffHash) + resumedNote(options.resumedAtGate), provenance) });
    log.info({ attempts: verified.attempts, pullRequest }, 'pull request opened');
    return { status: 'done', output: { status: 'pr_created', ticketId: item.id, attempts: verified.attempts, pullRequest } satisfies TicketOutcome, ...(risk === undefined ? {} : { eventPayload: { changeRisk: risk.tier, blastRadius: risk.blast.tier, verificationComplexity: risk.complexity.tier, files: risk.blast.files, lines: risk.blast.lines } }) };
  };

  /** Keeps the work on a quarantine branch for a human; nothing is deleted. Before the worktree exists there is no work to keep. */
  const quarantine = async (request: QuarantineRequest): Promise<string | undefined> => {
    if (!state.workspaceCreated) return undefined;
    const message = request.cause === 'blocked' ? `wip(${item.id}): blocked at ${request.stepId}` : request.cause === 'cancelled' ? `wip(${item.id}): stopped by a person at ${request.stepId}` : `wip(${item.id}): quarantined after ${request.attempts} attempt(s)`;
    await deps.workspace.commitAll(workspacePath, message);
    await deps.workspace.push(workspacePath, branches.work, branches.quarantine);
    /**
     * Only a failure after the agent worked counts against the lessons. Setup stops are not their fault: prepare,
     * baseline and plan stops leave `state.lessons` empty, and an agent or reviewer program that could not start, or
     * that the spending limit refused, sets `agentNotStarted`. Nor are an idle timeout, a person's stop or a hook block, whose cause is not `failed`.
     */
    const lessonsMissed = request.cause === 'failed' && state.agentNotStarted !== true;
    if (lessonsMissed && state.lessons.length > 0) deps.memory.markMissed?.(state.lessons.map((lesson) => lesson.id));
    log.warn({ attempts: request.attempts, branch: branches.quarantine, reason: request.reason }, request.cause === 'blocked' ? 'ticket blocked by a hook; work kept for human review' : 'ticket quarantined for human review');
    return branches.quarantine;
  };

  const cleanup = async (): Promise<void> => {
    if (!state.workspaceCreated) return;
    await deps.workspace.remove(workspacePath).catch((error: unknown) => {
      log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'worktree cleanup failed');
    });
  };

  const runtime: WorkflowRuntime<string | undefined> = {
    definition: planOn ? ticketToPrWithPlanWorkflow : ticketToPrWorkflow,
    steps: {
      triage: { id: 'triage', run: triage },
      recall: { id: 'recall', run: recall },
      ...(planOn ? { plan: { id: 'plan', run: plan } } : {}),
      implement: { id: 'implement', run: implement },
      verify: { id: 'verify', run: verify },
      dispatch: { id: 'dispatch', run: dispatch },
    },
    attempts: { verify: maxAttempts, ...(planOn ? { plan: options.plan?.maxAttempts ?? 1 } : {}) },
    idleTimeoutMs: withPlanIdle(stepIdleTimeouts(deps.verifyIdleTimeoutMs, deps.agentIdleTimeoutMs), planOn),
    quarantine,
    cleanup,
  };
  return { runtime, triageResult: () => state.triage };
}

/** Maps the engine's run result back onto the ticket outcome the gateway has always returned. A stop before any worktree existed kept no branch, so it is reported as a stop with no branch, never as a quarantine branch. */
export function toTicketOutcome(item: WorkItem, result: RunResult<string | undefined>, needsHuman: boolean): TicketOutcome {
  switch (result.status) {
    case 'completed':
      return result.outputs['dispatch'] as TicketOutcome;
    case 'skipped':
    case 'not_triggered':
      return { status: 'ignored', ticketId: item.id, needsHuman };
    case 'paused':
      if (result.stepId === PLAN_STEP.id) return { status: 'awaiting_review', ticketId: item.id, gateId: result.gateId };
      return { status: 'blocked', ticketId: item.id, stepId: result.stepId, reason: `paused at gate ${result.gateId}`, fault: classifyStop('blocked', `paused at gate ${result.gateId}`) };
    case 'blocked':
      return { status: 'blocked', ticketId: item.id, stepId: result.stepId, reason: result.reason, fault: result.fault, ...(result.preserved ? { branch: result.preserved } : {}) };
    case 'quarantined':
      if (result.preserved === undefined) return { status: 'blocked', ticketId: item.id, stepId: result.stepId, reason: `stopped at the ${result.stepId} step: ${result.reason}; no branch was created`, fault: result.fault };
      return { status: 'quarantined', ticketId: item.id, attempts: result.attempts, branch: result.preserved, reason: result.reason, fault: result.fault };
  }
}

/** Runs ticket-to-pr for one work item. Ticket text is never logged; only the id and outcome are. */
export async function runTicketToPr(item: WorkItem, deps: PipelineDeps, options: TicketToPrRunOptions = {}): Promise<TicketOutcome> {
  const { runtime, triageResult } = createTicketToPrRuntime(item, deps, options);
  const result = await runWorkflow(runtime, workEventFromItem(item), { logger: deps.logger, hooks: deps.hooks, personas: deps.personas, events: deps.events, registry: deps.registry });
  return toTicketOutcome(item, result, triageResult()?.needsHuman ?? false);
}
