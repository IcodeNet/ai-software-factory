import type { Logger } from '../logging/logger';
import type { Gate } from '../ports/gate';
import type { EventSink, RunEventInput } from '../ports/run-event';
import type { GateStore } from '../gate/types';
import { endPlanWait, type PlanResumeDeps } from './plan-resume';
import { PLAN_STEP } from './plan-stage';
import { TICKET_TO_PR_ID } from './ticket-to-pr';

/** The same 15-minute beat as the scan and AEEP tick (CHECK_EVERY_MS), on a timer of its own. */
export const PLAN_EXPIRY_EVERY_MS = 15 * 60 * 1000;

/**
 * An expired plan gate ends its ticket's run (ADR 0130, step 4): one `run.finished` event, outcome `failed`, fault
 * `GATE_EXPIRED`, for the run that paused there (its id is in the resume point; the gate id is in the payload), and
 * the waiting row is moved on.
 * The store calls this once per gate, when the gate turns expired. No worktree exists, so nothing is quarantined.
 */
export async function onPlanExpired(gate: Pick<Gate, 'id' | 'workflowId' | 'stepId' | 'correlationId'>, deps: { gates: Pick<GateStore, 'resumePoint'>; jobs?: PlanResumeDeps['jobs']; events?: EventSink; runFinished?: (runId: string) => boolean | undefined }): Promise<void> {
  if (gate.workflowId !== TICKET_TO_PR_ID || gate.stepId !== PLAN_STEP.id) return;
  endPlanWait(deps.jobs, gate);
  const runId = await runIdOf(gate.id, deps.gates);
  // The start-up backfill may have finished this run already; one event per gate, whichever writes first.
  if (deps.runFinished?.(runId) === true) return;
  deps.events?.emit(expiredEvent(gate.id, runId));
}

/** The run that paused at the gate, so its own event stream ends; a gate from before the id was stored uses its own id. */
async function runIdOf(gateId: string, gates: Pick<GateStore, 'resumePoint'>): Promise<string> {
  return (await gates.resumePoint(gateId))?.runId ?? gateId;
}

function expiredEvent(gateId: string, runId: string): RunEventInput {
  return { type: 'run.finished', runId, workflow: TICKET_TO_PR_ID, outcome: 'failed', payload: { fault: 'GATE_EXPIRED', gateId } };
}

/**
 * At start-up: writes the missing `run.finished` event of every expired plan gate whose run is still in the event log
 * without one, as when the gateway stopped after an expiry but before its listener ran. A run already finished, or
 * no longer kept, gets nothing, so each gate has at most one such event. Returns how many it wrote.
 */
export async function finishExpiredRuns(gates: Pick<GateStore, 'resumePoint'> & { endedFor(workflowId: string, stepId: string): Promise<{ id: string; state: 'rejected' | 'expired' }[]> }, events: EventSink, runFinished: (runId: string) => boolean | undefined): Promise<number> {
  let written = 0;
  for (const gate of (await gates.endedFor(TICKET_TO_PR_ID, PLAN_STEP.id)).filter((each) => each.state === 'expired')) {
    const runId = await runIdOf(gate.id, gates);
    if (runFinished(runId) !== false) continue;
    events.emit(expiredEvent(gate.id, runId));
    written += 1;
  }
  return written;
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
