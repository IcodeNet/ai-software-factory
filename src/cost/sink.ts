import type { EventSink, RunEventInput } from '../ports/run-event';
import type { CostRecorder, RunCost } from './recorder';
import type { RunCostRow } from './sqlite-run-cost-store';

export interface CostSinkDeps {
  recorder: Pick<CostRecorder, 'bindRun' | 'finish'>;
  store: { record(row: RunCostRow): void };
  logger: { warn(fields: Record<string, unknown>, message: string): void };
  now?: () => Date;
}

/** Totals rounded for display and storage; six places keeps sub-cent amounts visible. */
export function rounded(cost: RunCost): RunCost {
  return { ...cost, amount: Math.round(cost.amount * 1e6) / 1e6, agentAmount: Math.round(cost.agentAmount * 1e6) / 1e6 };
}

/**
 * Wraps the run-event sink so cost tracking needs no engine change. `run.started` binds the run's async context to
 * the recorder; `run.finished` stores the totals and adds them to the event as `payload.cost`. A store failure is
 * logged and the event still goes out, because EventSink.emit must never throw into a run.
 */
export function withCostSink(inner: EventSink, deps: CostSinkDeps): EventSink {
  const now = deps.now ?? (() => new Date());
  return {
    emit(event: RunEventInput) {
      if (event.type === 'run.started') deps.recorder.bindRun(event.runId);
      if (event.type !== 'run.finished') return inner.emit(event);
      const totals = deps.recorder.finish(event.runId);
      if (!totals) return inner.emit(event);
      const cost = rounded(totals);
      try {
        deps.store.record({ runId: event.runId, workflow: event.workflow, finishedAt: event.timestamp ?? now().toISOString(), ...cost });
      } catch (error) {
        deps.logger.warn({ runId: event.runId, reason: error instanceof Error ? error.message : 'unknown' }, 'run cost not stored');
      }
      inner.emit({ ...event, payload: { ...event.payload, cost } });
    },
  };
}
