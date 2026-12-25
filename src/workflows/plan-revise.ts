import { eventFromResumePoint, tailRuntime } from '../gate/resume';
import { PENDING_STATES, type GateStore } from '../gate/types';
import { awaitingResultLine, finalStateOf, resultOf, revisingResultLine } from '../gateway/job-result';
import type { Gate } from '../ports/gate';
import type { NotifyPort } from '../ports/notify';
import { runWorkflow } from './engine';
import { PLAN_STEP } from './plan-stage';
import { type PlanResumeDeps, type PlanResumeOutcome } from './plan-resume';
import { createTicketToPrRuntime, TICKET_TO_PR_ID, toTicketOutcome, workItemFromStored } from './ticket-to-pr';
import type { WorkflowRuntime } from './types';

const NO_ROUND = { revision: 0, maxRevisions: 0, maxAttempts: 1 };

export interface PlanReviseDeps extends Omit<PlanResumeDeps, 'gates'> {
  gates: Pick<GateStore, 'open' | 'get' | 'audit' | 'resumePoint' | 'latestFor' | 'claimRevision'>;
  notify?: NotifyPort;
  /** True once a confirmed gate's resume is over (`resumeFinishedIn`); a later round still resuming counts as a wait. */
  resumeFinished?: (gateId: string) => Promise<boolean>;
}

/** What a person must read when no change requests are left: the run ended, and the ticket needs them. */
export function rejectedAtLimitLine(gateId: string): string {
  return `plan rejected at gate ${gateId} with no change requests left; the run ended with no branch and a person must take the ticket on`;
}

/**
 * Re-plans once after a person asked for changes (ADR 0130, step 4). The revision claim is the first act, so a double
 * reject re-plans once; a job rebuilt after a restart (`recovered`) runs again under its key, as a resume does, with
 * one gateway per database. The round comes from the stored resume point, never from a request. The planner gets the
 * reason as untrusted text, and the run pauses at a new gate for round `revision + 1`.
 */
export async function revisePlan(gateId: string, deps: PlanReviseDeps, recovered = false): Promise<PlanResumeOutcome> {
  const claimed = await deps.gates.claimRevision(gateId);
  const gate = await deps.gates.get(gateId);
  if (!claimed && !(recovered && gate?.state === 'rejected')) return { status: 'not_resumed', gateId, reason: gate?.state === 'rejected' ? 'the plan was already re-planned' : `the gate is ${gate?.state ?? 'missing'}` };
  const point = await deps.gates.resumePoint(gateId);
  if (gate === undefined || point === undefined) return { status: 'not_resumed', gateId, reason: 'the gate has no resume point' };
  const event = eventFromResumePoint(point);
  const item = workItemFromStored(point.workItem, event);
  const round = point.plan ?? NO_ROUND;
  // A reject that came while the first run was still pausing left the row on the waiting line, not the re-planning one.
  const settle = (state: Parameters<NonNullable<PlanResumeDeps['jobs']>['replaceResult']>[2], result: string): void => {
    if (deps.jobs?.replaceResult(item.id, revisingResultLine(gateId), state, result) !== true) deps.jobs?.replaceResult(item.id, awaitingResultLine(gateId), state, result);
  };
  if (round.revision >= round.maxRevisions) {
    settle('done', rejectedAtLimitLine(gateId));
    return { status: 'ignored', ticketId: item.id, needsHuman: true };
  }
  // A recovered job may already have opened the next round's gate before a crash: that gate stands, and no second one opens.
  const latest = await deps.gates.latestFor(TICKET_TO_PR_ID, PLAN_STEP.id, gate.correlationId);
  if (latest !== undefined && latest.id !== gateId) {
    const stillWaiting = PENDING_STATES.includes(latest.state) || (latest.state === 'confirmed' && deps.resumeFinished !== undefined && !(await deps.resumeFinished(latest.id)));
    if (stillWaiting) {
      settle('done', awaitingResultLine(latest.id));
      return { status: 'awaiting_review', ticketId: item.id, gateId: latest.id };
    }
    return { status: 'not_resumed', gateId, reason: `the next round's gate ${latest.id} was already answered` };
  }
  const feedback = (await deps.gates.audit(gateId)).filter((entry) => entry.decision === 'reject').map((entry) => entry.reason).join('\n');
  const gateOptions = { store: deps.gates, expiryHours: gate.policy.expiresAfterHours, round: { revision: round.revision + 1, maxRevisions: round.maxRevisions }, ...(deps.notify === undefined ? {} : { notify: deps.notify }) };
  const { runtime } = createTicketToPrRuntime(item, deps.pipeline, { plan: { maxAttempts: round.maxAttempts, feedback, gate: gateOptions } });
  const tail = tailRuntime(runtime as WorkflowRuntime<unknown>, 'recall', point.previous);
  if (tail === undefined || tail.definition.steps[0]?.id !== PLAN_STEP.id) return { status: 'not_resumed', gateId, reason: 'the plan step is not next' };
  const { logger, hooks, personas, events, registry } = deps.pipeline;
  let result: Awaited<ReturnType<typeof runWorkflow>>;
  try {
    result = await runWorkflow(tail, event, { logger, hooks, personas, events, registry });
  } catch (error) {
    settle('failed', `the new plan failed: ${error instanceof Error ? error.message : 'unknown error'}`);
    throw error;
  }
  const outcome = toTicketOutcome(item, result as Parameters<typeof toTicketOutcome>[1], false);
  settle(finalStateOf(outcome), resultOf(outcome) ?? 'the new plan ended with no result');
  return outcome;
}

/**
 * What a reject does to a plan gate. With change requests left (round stored server-side), the ticket row moves to
 * "changes requested" and a revision job is queued, so one reject click starts an agent run. At the limit the run ends,
 * needing a person. Other gates are left alone.
 */
export async function onPlanRejected(gate: Pick<Gate, 'id' | 'workflowId' | 'stepId' | 'correlationId'>, deps: { gates: Pick<GateStore, 'resumePoint'>; jobs?: PlanResumeDeps['jobs']; enqueue: (gateId: string, ticketId: string) => 'accepted' | 'duplicate' | 'closed'; afterCurrentJobs?: (settle: () => void) => void }): Promise<'revise' | 'ended' | 'refused' | 'skipped'> {
  if (gate.workflowId !== TICKET_TO_PR_ID || gate.stepId !== PLAN_STEP.id) return 'skipped';
  const round = (await deps.gates.resumePoint(gate.id))?.plan ?? NO_ROUND;
  if (round.revision < round.maxRevisions) {
    // Queued first: a refused enqueue (the queue closing, or a failed ledger write) leaves the row as it was, so the startup sweep or a re-delivery tries again.
    if (deps.enqueue(gate.id, gate.correlationId) === 'closed') return 'refused';
    deps.jobs?.replaceResult(gate.correlationId, awaitingResultLine(gate.id), 'done', revisingResultLine(gate.id));
    return 'revise';
  }
  const end = (): boolean => deps.jobs?.replaceResult(gate.correlationId, awaitingResultLine(gate.id), 'done', rejectedAtLimitLine(gate.id)) === true;
  // The first job may still be writing its pause; once the jobs now running end, the waiting line it writes is ended too.
  if (!end()) deps.afterCurrentJobs?.(() => void end());
  return 'ended';
}
