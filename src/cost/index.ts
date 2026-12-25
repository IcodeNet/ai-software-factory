import type { Config } from '../config/env';
import type { JournalMode } from '../memory/sqlite-store';
import type { EventSink } from '../ports/run-event';
import type { AgentRunnerPort } from '../ports/agent-runner';
import type { TieredModels } from '../ports/model';
import { DAYS_FOR_LIMIT, limitAgent, spendStatus, type CostLimit, type SpendStatus } from './limit';
import { meterAgent, meterModel } from './meter';
import { loadPricing } from './pricing';
import { CostRecorder } from './recorder';
import { rounded, withCostSink } from './sink';
import { randomUUID } from 'node:crypto';
import { SqliteRunCostStore, type RunCostRow } from './sqlite-run-cost-store';

export interface CostTracking {
  meterModels(models: TieredModels): TieredModels;
  /** Records each agent run's usage, and refuses the run once COST_LIMIT is reached. */
  meterAgent(runner: AgentRunnerPort): AgentRunnerPort;
  /** Undefined when no COST_LIMIT is set. */
  spend(): SpendStatus | undefined;
  wrapSink(sink: EventSink): EventSink;
  /**
   * Counts the model calls `work` makes outside any ticket run as one cost row of their own, under `workflow` and a new
   * run id, so they show on the Cost screen and count towards COST_LIMIT. Nothing is stored when no call was made.
   */
  trackRun<T>(workflow: string, work: () => Promise<T>): Promise<T>;
  /** Rows finished in the last `days` days, for the cost dashboard; [] when cost tracking is off. */
  since(days: number, now?: Date): RunCostRow[];
  close(): void;
}

/** Everything passes through unchanged when COST_PRICING_PATH is unset. */
export const COST_TRACKING_OFF: CostTracking = { meterModels: (models) => models, meterAgent: (runner) => runner, spend: () => undefined, wrapSink: (sink) => sink, trackRun: (_workflow, work) => work(), since: () => [], close: () => undefined };

export type CostConfig = Pick<Config, 'COST_PRICING_PATH' | 'SQLITE_DB_PATH'> & Partial<Pick<Config, 'COST_LIMIT' | 'COST_LIMIT_PERIOD'>> & { SQLITE_JOURNAL_MODE: JournalMode };

/** A bad pricing file throws PricingLoadError here, so the gateway fails at startup instead of mispricing runs. */
export function wireCostTracking(config: CostConfig, logger: { warn(fields: Record<string, unknown>, message: string): void }): CostTracking {
  if (config.COST_PRICING_PATH === undefined) return COST_TRACKING_OFF;
  const pricing = loadPricing(config.COST_PRICING_PATH);
  const recorder = new CostRecorder(pricing);
  const store = new SqliteRunCostStore(config.SQLITE_DB_PATH, { journalMode: config.SQLITE_JOURNAL_MODE });
  const amount = config.COST_LIMIT;
  const limit = amount === undefined ? undefined : { amount, period: config.COST_LIMIT_PERIOD ?? 'month', currency: pricing.currency };
  const statusOf = (chosen: CostLimit): SpendStatus => spendStatus(store.since(DAYS_FOR_LIMIT), chosen, new Date());
  return {
    meterModels: (models) => meterModel(models, recorder),
    meterAgent: (runner) => {
      const metered = meterAgent(runner, recorder);
      return limit === undefined ? metered : limitAgent(metered, () => statusOf(limit));
    },
    spend: () => (limit === undefined ? undefined : statusOf(limit)),
    wrapSink: (sink) => withCostSink(sink, { recorder, store, logger }),
    trackRun: async (workflow, work) => {
      const runId = `${workflow}-${randomUUID()}`;
      try {
        return await recorder.runIn(runId, work);
      } finally {
        const totals = recorder.finish(runId);
        if (totals !== undefined && totals.calls > 0) {
          try {
            store.record({ runId, workflow, finishedAt: new Date().toISOString(), ...rounded(totals) });
          } catch (error) {
            logger.warn({ runId, reason: error instanceof Error ? error.message : 'unknown' }, 'run cost not stored');
          }
        }
      }
    },
    since: (days, now) => store.since(days, now),
    close: () => store.close(),
  };
}

export { CostRecorder, estimateTokens, CHARS_PER_TOKEN, type CostStatus, type RunCost } from './recorder';
export { loadPricing, parsePricing, PricingLoadError, type Pricing } from './pricing';
export { SqliteRunCostStore, type RunCostRow } from './sqlite-run-cost-store';
export { meterAgent, meterModel } from './meter';
export { limitAgent, spendStatus, type SpendStatus } from './limit';
export { withCostSink } from './sink';
