import type { Logger } from '../logging/logger';
import type { Gate } from '../ports/gate';
import type { EventSink } from '../ports/run-event';
import { endPlanWait, type PlanResumeDeps } from './plan-resume';
import { PLAN_STEP } from './plan-stage';
import { TICKET_TO_PR_ID } from './ticket-to-pr';

/** The same 15-minute beat as the scan and AEEP tick (CHECK_EVERY_MS), on a timer of its own. */
export const PLAN_EXPIRY_EVERY_MS = 15 * 60 * 1000;

/**
 * An expired plan gate ends its ticket's run (ADR 0130, step 4): one `run.finished` event, outcome `failed`, fault
 * `GATE_EXPIRED`, under the gate's id (it has the run-id shape and names the ticket), and the waiting row is moved on.
 * The store calls this once per gate, when the gate turns expired. No worktree exists, so nothing is quarantined.
 */
export function onPlanExpired(gate: Pick<Gate, 'id' | 'workflowId' | 'stepId' | 'correlationId'>, deps: { jobs?: PlanResumeDeps['jobs']; events?: EventSink }): void {
  if (gate.workflowId !== TICKET_TO_PR_ID || gate.stepId !== PLAN_STEP.id) return;
  endPlanWait(deps.jobs, gate);
  deps.events?.emit({ type: 'run.finished', runId: gate.id, workflow: TICKET_TO_PR_ID, outcome: 'failed', payload: { fault: 'GATE_EXPIRED', gateId: gate.id } });
}

/**
 * Expires overdue gates at start-up and every 15 minutes, so a plan gate ends on time and not only when it is next read.
 * It sits beside the AEEP settlement sweep (ADR 0144) rather than on its tick: that tick runs only with the AEEP switch
 * on, and the two touch different tables. The timer never holds the process open; the returned function stops it.
 */
export function startPlanExpirySweep(gates: { expireDue(): Promise<string[]> }, logger: Pick<Logger, 'warn'>, everyMs = PLAN_EXPIRY_EVERY_MS): () => void {
  const sweep = (): void => {
    gates.expireDue().catch((error: unknown) => logger.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'gate expiry sweep failed; it runs again on the next tick'));
  };
  sweep();
  const timer = setInterval(sweep, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
