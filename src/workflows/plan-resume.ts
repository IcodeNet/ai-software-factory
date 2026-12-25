import { classifyStop } from '../fault/taxonomy';
import { confirmedGateOutput, eventFromResumePoint, tailRuntime } from '../gate/resume';
import { PENDING_STATES, type GateStore } from '../gate/types';
import { awaitingResultLine, finalStateOf, resultOf } from '../gateway/job-result';
import type { FinalJobState, JobState } from '../ledger/job-ledger';
import { checkOutput } from '../personas/output-schemas';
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
}

const resumingLine = (gateId: string): string => `plan approved at gate ${gateId}; the run is going on as job ${planResumeKey(gateId)}`;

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
 * or a second replica resumes once. A job rebuilt from the ledger after a restart (`recovered`) may find its own claim
 * already taken: the ledger row is its proof of ownership, so it runs again under the same key.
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
  const { runtime } = createTicketToPrRuntime(item, deps.pipeline, { plan: {}, resumedAtGate: gateId });
  const tail = tailRuntime(runtime as WorkflowRuntime<unknown>, PLAN_STEP.id, { ...point.previous, [PLAN_STEP.id]: plan });
  if (tail === undefined) return { status: 'not_resumed', gateId, reason: 'no step follows the plan step' };
  const { logger, hooks, personas, events, registry } = deps.pipeline;
  const result = await runWorkflow(tail, event, { logger, hooks, personas, events, registry });
  const outcome = toTicketOutcome(item, result as Parameters<typeof toTicketOutcome>[1], false);
  settle(finalStateOf(outcome), resultOf(outcome) ?? 'the resumed run ended with no result', resumingLine(gateId));
  return outcome;
}

export interface PlanInFlightSources {
  gates: Pick<GateStore, 'latestFor'>;
  jobs: { latestStateOf(key: string): JobState | undefined };
}

const FINISHED: readonly JobState[] = ['done', 'failed', 'quarantined'];

/**
 * True while a ticket's plan is in flight, so a re-delivered ticket is dropped (ADR 0130): its newest plan gate is still
 * waiting, or it was confirmed and its resume job is queued, running or not written yet. The first job already ended at
 * the pause, so queue keys alone cannot catch this.
 */
export async function planInFlight(ticketId: string, sources: PlanInFlightSources): Promise<boolean> {
  const gate = await sources.gates.latestFor(TICKET_TO_PR_ID, PLAN_STEP.id, ticketId);
  if (gate === undefined) return false;
  if (PENDING_STATES.includes(gate.state)) return true;
  if (gate.state !== 'confirmed') return false;
  const resume = sources.jobs.latestStateOf(planResumeKey(gate.id));
  return resume === undefined || !FINISHED.includes(resume);
}
