import { Decimal } from 'decimal.js';
import type { AgentRunnerPort } from '../ports/agent-runner';
import type { CostLimitPeriod } from './limit-periods';
import type { RunCostRow } from './sqlite-run-cost-store';

export interface CostLimit {
  amount: number;
  period: CostLimitPeriod;
  currency: string;
}

export interface SpendStatus {
  spent: number;
  limit: number;
  currency: string;
  period: CostLimitPeriod;
  /** Start of the current period, UTC, as an ISO time. */
  since: string;
  reached: boolean;
}

const DAY_MS = 86_400_000;

/** UTC on purpose, like the Cost screen buckets, so the period does not move with the server's time zone. Weeks start on Monday. */
export function periodStart(now: Date, period: CostLimitPeriod): Date {
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (period === 'day') return new Date(day);
  if (period === 'month') return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const daysSinceMonday = (now.getUTCDay() + 6) % 7;
  return new Date(day - daysSinceMonday * DAY_MS);
}

/** Adds as Decimal; only rows in the limit's currency count, so a price list change never mixes currencies into one sum. */
export function spendStatus(rows: readonly RunCostRow[], limit: CostLimit, now: Date): SpendStatus {
  const since = periodStart(now, limit.period).toISOString();
  const spent = rows.filter((row) => row.finishedAt >= since && row.currency === limit.currency).reduce((sum, row) => sum.plus(row.amount), new Decimal(0));
  return { spent: spent.toNumber(), limit: limit.amount, currency: limit.currency, period: limit.period, since, reached: spent.greaterThanOrEqualTo(limit.amount) };
}

export function limitReason(status: SpendStatus): string {
  return `spending limit reached: ${status.spent.toFixed(2)} of ${status.limit.toFixed(2)} ${status.currency} spent this ${status.period}. Fix: raise COST_LIMIT, or wait for the next ${status.period}`;
}

/** How many days of rows cover any period, so one read of the store is enough. */
export const DAYS_FOR_LIMIT = 32;

/**
 * Checks the spend before every agent run, so a ticket already under way also stops at its next run. Only finished
 * runs are counted, so the run in progress when the limit is crossed can still overshoot it. A refusal is final
 * (not retryable): another attempt would only be refused again. It is marked `notStarted`: no agent did any work.
 */
export function limitAgent(runner: AgentRunnerPort, check: () => SpendStatus): AgentRunnerPort {
  return async (request) => {
    const status = check();
    if (status.reached) return { status: 'failed', reason: limitReason(status), retryable: false, notStarted: true };
    return runner(request);
  };
}
