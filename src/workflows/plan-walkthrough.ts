import type { SqliteGateStore } from '../gate/sqlite-gate-store';
import { GATE_APPROVER_ROLE } from '../gate/types';
import type { Approver } from '../ports/gate';
import type { WorkItem } from '../ports/work-item';
import { processTicket } from '../gateway/pipeline';
import { resumePlan, type PlanResumeOutcome } from './plan-resume';
import { revisePlan } from './plan-revise';
import type { PipelineDeps, TicketOutcome } from './ticket-to-pr';

/** The person the offline walkthrough acts as; a real approver sends their own handle with the gate token. */
const SAMPLE_APPROVER: Approver = { id: 'sample.reviewer', displayName: 'Sample reviewer', roles: [GATE_APPROVER_ROLE] };

export interface PlanWalkthrough {
  /** One plain line per thing that happened, in order. */
  steps: string[];
  outcome: TicketOutcome | PlanResumeOutcome;
}

/**
 * The plan gate end to end, in process (ADR 0130): the ticket plans and pauses, a person answers the gate the way the
 * gate routes would, and the follow-up job runs. With `askForChanges`, the first plan is rejected with a reason, the
 * planner runs again and the second plan is approved. Used by `npm run sample:workflow -- --plan`.
 */
export async function walkPlanGate(item: WorkItem, deps: { pipeline: PipelineDeps; gates: SqliteGateStore }, askForChanges: boolean): Promise<PlanWalkthrough> {
  const steps: string[] = [];
  const round = { revision: 0, maxRevisions: askForChanges ? 1 : 0 };
  const paused = await processTicket(item, deps.pipeline, { maxAttempts: 1, gate: { store: deps.gates, expiryHours: 48, round } });
  if (paused.status !== 'awaiting_review') return { steps: [...steps, `the ticket did not pause at a plan gate: ${paused.status}`], outcome: paused };
  steps.push(`planned and paused at gate ${paused.gateId}`);
  let gateId = paused.gateId;
  if (askForChanges) {
    await deps.gates.decide(gateId, SAMPLE_APPROVER, { kind: 'reject', itemId: 'plan', reason: 'Also say what greet() returns for an empty name' });
    steps.push(`rejected gate ${gateId} with a reason, which starts one planner run`);
    const revised = await revisePlan(gateId, { gates: deps.gates, pipeline: deps.pipeline });
    if (revised.status !== 'awaiting_review') return { steps: [...steps, `the new plan did not pause at a gate: ${revised.status}`], outcome: revised };
    gateId = revised.gateId;
    steps.push(`planned again and paused at gate ${gateId}`);
  }
  await deps.gates.decide(gateId, SAMPLE_APPROVER, { kind: 'approve', itemId: 'plan' });
  await deps.gates.confirm(gateId, SAMPLE_APPROVER);
  steps.push(`approved and confirmed gate ${gateId}`);
  const outcome = await resumePlan(gateId, { gates: deps.gates, pipeline: deps.pipeline });
  steps.push(`resumed at implement: ${outcome.status}`);
  return { steps, outcome };
}
