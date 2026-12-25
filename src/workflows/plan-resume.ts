import { classifyStop } from '../fault/taxonomy';
import { confirmedGateOutput, eventFromResumePoint, tailRuntime } from '../gate/resume';
import { PENDING_STATES, type GateStore } from '../gate/types';
import type { Gate } from '../ports/gate';
import { awaitingResultLine, finalStateOf, resultOf, resumingResultLine } from '../gateway/job-result';
import fs from 'node:fs';
import { shellQuote } from '../lib/shell-quote';
import type { FinalJobState, JobState } from '../ledger/job-ledger';
import { checkOutput } from '../personas/output-schemas';
import type { WorkItem } from '../ports/work-item';
import { runWorkflow } from './engine';
import { PLAN_STEP, WORK_PLAN_TYPE, type WorkPlan } from './plan-stage';
import { createTicketToPrRuntime, TICKET_TO_PR_ID, toTicketOutcome, workItemFromStored, type PipelineDeps, type TicketOutcome } from './ticket-to-pr';
import type { WorkflowRuntime } from './types';

/** The queue key of a plan's resume job: one per gate, so the same confirm can never queue two. */
export function planResumeKey(gateId: string): string {
  return `plan-resume:${gateId}`;
}

/** What a resume job ends with when it does not run the ticket; it carries no ticket text. */
export type PlanResumeOutcome = TicketOutcome | { status: 'not_resumed'; gateId: string; reason: string };

export interface PlanResumeDeps {
  gates: Pick<GateStore, 'get' | 'audit' | 'resumePoint' | 'claimResume'>;
  pipeline: PipelineDeps;
  /** Moves the ticket's own ledger row off "waiting for plan review"; absent without the job ledger. */
  jobs?: { replaceResult(key: string, from: string, state: FinalJobState, result: string): boolean };
  /** The repository the worktrees belong to, for the Fix line of a leftover worktree. */
  repoPath?: string;
  /** Whether a path exists; tests pass their own. */
  exists?: (path: string) => boolean;
}

const resumingLine = resumingResultLine;

/** The confirmed plan, checked again: a reviewer's edit is untrusted (ADR 0127), and an unreadable plan must stop the run, not vanish. */
async function confirmedPlan(deps: PlanResumeDeps, gateId: string): Promise<WorkPlan | undefined> {
  const gate = await deps.gates.get(gateId);
  if (gate === undefined) return undefined;
  const item = (await confirmedGateOutput(deps.gates, gate)).items.find((each) => each.type === WORK_PLAN_TYPE);
  const checked = checkOutput('work-plan', item?.payload);
  return checked.ok ? (checked.value as WorkPlan) : undefined;
}

/**
 * Runs a ticket on from `implement` once a person confirmed its plan. The claim is the first act, so a double confirm
 * resumes once. A job rebuilt from the ledger after a restart (`recovered`) may find its own claim already taken: the
 * ledger row is its proof of ownership, so it runs again under the same key. That assumes one gateway per database,
 * the job ledger's own rule; two gateways recovering the same file could both run it.
 */
export async function resumePlan(gateId: string, deps: PlanResumeDeps, recovered = false): Promise<PlanResumeOutcome> {
  const claimed = await deps.gates.claimResume(gateId);
  const gate = await deps.gates.get(gateId);
  if (!claimed && !(recovered && gate?.state === 'confirmed')) return { status: 'not_resumed', gateId, reason: gate?.state === 'confirmed' ? 'the plan was already resumed' : `the gate is ${gate?.state ?? 'missing'}` };
  const point = await deps.gates.resumePoint(gateId);
  if (gate === undefined || point === undefined) return { status: 'not_resumed', gateId, reason: 'the gate has no resume point' };
  const event = eventFromResumePoint(point);
  const item = workItemFromStored(point.workItem, event);
  const settle = (state: FinalJobState, result: string, from: string): void => void deps.jobs?.replaceResult(item.id, from, state, result);
  settle('done', resumingLine(gateId), awaitingResultLine(gateId));
  const plan = await confirmedPlan(deps, gateId);
  if (plan === undefined) {
    const reason = 'stopped at the plan step: the confirmed plan is not a valid work plan (a JSON object listing the steps, each with a summary and the files it touches, and the risks); no branch was created';
    const refused: TicketOutcome = { status: 'blocked', ticketId: item.id, stepId: PLAN_STEP.id, reason, fault: classifyStop('blocked', reason) };
    settle(finalStateOf(refused), resultOf(refused) ?? reason, resumingLine(gateId));
    return refused;
  }
  const workspacePath = deps.pipeline.workspacePathFor(item.id);
  if (recovered && (deps.exists ?? fs.existsSync)(workspacePath)) {
    // A crash mid-run left its worktree, maybe with edits; recreating the branch over it fails, so it is kept for a person.
    const repo = shellQuote(deps.repoPath ?? '<repo path>');
    const reason = `stopped at the implement step: the worktree of the interrupted run is still at ${workspacePath}, so it was kept as it is and the run did not start again. Fix: look at its changes and keep what you need, then git -C ${repo} worktree remove --force ${shellQuote(workspacePath)}; sending the ticket again then plans afresh and waits for a new approval`;
    const kept: TicketOutcome = { status: 'blocked', ticketId: item.id, stepId: 'implement', reason, fault: classifyStop('blocked', reason) };
    settle(finalStateOf(kept), resultOf(kept) ?? reason, resumingLine(gateId));
    return kept;
  }
  const { runtime } = createTicketToPrRuntime(item, deps.pipeline, { plan: {}, resumedAtGate: gateId });
  const tail = tailRuntime(runtime as WorkflowRuntime<unknown>, PLAN_STEP.id, { ...point.previous, [PLAN_STEP.id]: plan });
  if (tail === undefined) return { status: 'not_resumed', gateId, reason: 'no step follows the plan step' };
  const { logger, hooks, personas, events, registry } = deps.pipeline;
  let result: Awaited<ReturnType<typeof runWorkflow>>;
  try {
    result = await runWorkflow(tail, event, { logger, hooks, personas, events, registry });
  } catch (error) {
    settle('failed', `the resumed run failed: ${error instanceof Error ? error.message : 'unknown error'}`, resumingLine(gateId));
    throw error;
  }
  const outcome = toTicketOutcome(item, result as Parameters<typeof toTicketOutcome>[1], false);
  settle(finalStateOf(outcome), resultOf(outcome) ?? 'the resumed run ended with no result', resumingLine(gateId));
  return outcome;
}

export interface PlanInFlightSources {
  gates: Pick<GateStore, 'latestFor' | 'wasResumed' | 'resumePoint'>;
  jobs: { latestStateOf(key: string): JobState | undefined };
}

const FINISHED: readonly JobState[] = ['done', 'failed', 'quarantined'];

/**
 * Where a ticket's plan stands, for a re-delivered ticket (ADR 0130). `waiting`: its newest plan gate is still open or
 * decided, or it was confirmed and its resume job is queued or running, so the ticket is dropped; the first job already
 * ended at the pause, so queue keys alone cannot catch this. `resume_missing`: the gate was confirmed but no resume job
 * was ever written (a lost enqueue or a crash), so the caller queues that resume instead of dropping the ticket for good.
 */
export type PlanStanding = { state: 'none' } | { state: 'waiting' } | { state: 'resume_missing'; gateId: string; decision: 'confirmed' | 'revise' };

export async function planStanding(ticketId: string, sources: PlanInFlightSources): Promise<PlanStanding> {
  const gate = await sources.gates.latestFor(TICKET_TO_PR_ID, PLAN_STEP.id, ticketId);
  if (gate === undefined) return { state: 'none' };
  if (PENDING_STATES.includes(gate.state)) return { state: 'waiting' };
  if (gate.state !== 'confirmed' && gate.state !== 'rejected') return { state: 'none' };
  const resume = await resumeStateOf(gate.id, sources);
  if (resume === 'pending') return { state: 'waiting' };
  if (resume === 'finished') return { state: 'none' };
  // A rejected gate is followed up only while change requests are left; at the limit its run has ended.
  if (gate.state === 'rejected' && !(await revisionsLeft(gate.id, sources.gates))) return { state: 'none' };
  return { state: 'resume_missing', gateId: gate.id, decision: gate.state === 'rejected' ? 'revise' : 'confirmed' };
}

/**
 * A confirmed gate's resume, from the gate's own claim first, because finished ledger rows are purged after
 * JOB_LEDGER_RETENTION_DAYS. A resume job still queued or running is `pending`. Otherwise a gate whose claim was taken
 * is `finished`, with or without its row. One whose claim was never taken is `missing` when it has no row (a lost
 * confirm), and `finished` when its row ended.
 */
export async function resumeStateOf(gateId: string, sources: Pick<PlanInFlightSources, 'jobs'> & { gates: Pick<GateStore, 'wasResumed'> }): Promise<'missing' | 'pending' | 'finished'> {
  const row = sources.jobs.latestStateOf(planResumeKey(gateId));
  if (row !== undefined && !FINISHED.includes(row)) return 'pending';
  if (await sources.gates.wasResumed(gateId)) return 'finished';
  return row === undefined ? 'missing' : 'finished';
}

/** Whether a rejected plan gate may still ask the planner again; the round is read from the stored resume point. */
export async function revisionsLeft(gateId: string, gates: Pick<GateStore, 'resumePoint'>): Promise<boolean> {
  const round = (await gates.resumePoint(gateId))?.plan;
  return round !== undefined && round.revision < round.maxRevisions;
}

/** True once a confirmed gate's resume is over, so a ticket may plan afresh; see `resumeStateOf`. */
export function resumeFinishedIn(sources: Pick<PlanInFlightSources, 'jobs'> & { gates: Pick<GateStore, 'wasResumed'> }): (gateId: string) => Promise<boolean> {
  return async (gateId) => (await resumeStateOf(gateId, sources)) === 'finished';
}

export interface ReconcileSources {
  gates: Pick<GateStore, 'wasResumed' | 'resumePoint'> & { confirmedUnresumed(workflowId: string, stepId: string): Promise<{ id: string; correlationId: string }[]>; endedFor(workflowId: string, stepId: string): Promise<{ id: string; correlationId: string; state: 'rejected' | 'expired' }[]> };
  jobs: PlanInFlightSources['jobs'] & NonNullable<PlanResumeDeps['jobs']>;
}

/**
 * The startup sweep. It queues the resume of every confirmed plan gate whose claim was never taken and that has no
 * resume job (a lost confirm), idempotent by key: a gate with a ledger row, or already queued, is left. A rejected gate
 * whose follow-up was never written gets it now (`onRejected`): a revision while change requests are left, or the end of
 * its run at the limit. An expired gate's waiting row is ended, in case a stop came between the change and its row
 * update; a row already moved on is left, because only the exact waiting line is replaced. Returns the follow-ups queued.
 */
export async function reconcilePlans(sources: ReconcileSources, enqueue: (gateId: string, ticketId: string, decision: 'confirmed' | 'revise') => unknown, onRejected: (gate: { id: string; correlationId: string }) => Promise<unknown>): Promise<number> {
  const missing = (await sources.gates.confirmedUnresumed(TICKET_TO_PR_ID, PLAN_STEP.id)).filter((gate) => sources.jobs.latestStateOf(planResumeKey(gate.id)) === undefined);
  for (const gate of missing) enqueue(gate.id, gate.correlationId, 'confirmed');
  let revisions = 0;
  for (const gate of await sources.gates.endedFor(TICKET_TO_PR_ID, PLAN_STEP.id)) {
    if (gate.state === 'expired') endPlanWait(sources.jobs, { ...gate, workflowId: TICKET_TO_PR_ID, stepId: PLAN_STEP.id });
    else if ((await resumeStateOf(gate.id, sources)) === 'missing' && (await onRejected(gate)) === 'revise') revisions += 1;
  }
  return missing.length + revisions;
}

/** The ledger line of a ticket whose plan gate expired: the run ended, finished and not delivered. */
export function expiredResultLine(gateId: string): string {
  return `plan gate expired at gate ${gateId}: no one answered in time, so the run ended with no branch`;
}

/** Ends an expired plan's waiting row as failed, the outcome ADR 0130 gives an expiry; only the exact waiting line moves. */
export function endPlanWait(jobs: PlanResumeDeps['jobs'], gate: Pick<Gate, 'id' | 'workflowId' | 'stepId' | 'correlationId'>): void {
  if (gate.workflowId !== TICKET_TO_PR_ID || gate.stepId !== PLAN_STEP.id) return;
  jobs?.replaceResult(gate.correlationId, awaitingResultLine(gate.id), 'failed', expiredResultLine(gate.id));
}

/**
 * Posts a resumed run's result on the ticket, as the first job would have for an unplanned webhook ticket (ADR 0131).
 * The stored work item keeps the ticket's tracker address. A resume that did not run posts nothing.
 */
export async function writeBackAfterResume(gateId: string, outcome: PlanResumeOutcome, gates: Pick<GateStore, 'resumePoint'>, writeBack: ((item: WorkItem, outcome: unknown) => Promise<void>) | undefined): Promise<void> {
  if (writeBack === undefined || outcome.status === 'not_resumed') return;
  const point = await gates.resumePoint(gateId);
  if (point !== undefined) await writeBack(workItemFromStored(point.workItem, eventFromResumePoint(point)), outcome);
}
