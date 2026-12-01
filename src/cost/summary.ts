import { Decimal } from 'decimal.js';
import type { RunCostRow } from './sqlite-run-cost-store';

export type SummaryPeriod = 'day' | 'week' | 'month';

export interface CostBucket {
  /** Start of the bucket: `2026-10-26` for a day or a week (the Monday), `2026-10` for a month. */
  period: string;
  currency: string;
  amount: number;
  input: number;
  output: number;
  runs: number;
  calls: number;
  /** How many runs in the bucket were not status `actual`. */
  inexactRuns: number;
  /** The part of `amount` that coding agents spent; the rest is the gateway's own model calls. */
  agentAmount: number;
  /** Agent input tokens, all and from cache, for the cache hit rate. */
  agentInput: number;
  cachedInput: number;
}

interface Accumulator extends Omit<CostBucket, 'amount' | 'agentAmount'> {
  amount: Decimal;
  agentAmount: Decimal;
}

const DAY_MS = 86_400_000;

/** UTC on purpose, so a run's day does not depend on the server's time zone. */
function periodStart(finishedAt: string, period: SummaryPeriod): string | undefined {
  const time = Date.parse(finishedAt);
  if (Number.isNaN(time)) return undefined;
  const date = new Date(time);
  if (period === 'month') return date.toISOString().slice(0, 7);
  if (period === 'day') return date.toISOString().slice(0, 10);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(time - daysSinceMonday * DAY_MS).toISOString().slice(0, 10);
}

function compareText(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/** Amounts add as Decimal so that 0.1 + 0.2 is 0.3, not 0.30000000000000004. */
export function summariseCosts(rows: readonly RunCostRow[], period: SummaryPeriod): CostBucket[] {
  const buckets = new Map<string, Accumulator>();
  for (const row of rows) {
    const start = periodStart(row.finishedAt, period);
    if (start === undefined) continue;
    const key = JSON.stringify([start, row.currency]);
    const bucket = buckets.get(key) ?? { period: start, currency: row.currency, amount: new Decimal(0), agentAmount: new Decimal(0), agentInput: 0, cachedInput: 0, input: 0, output: 0, runs: 0, calls: 0, inexactRuns: 0 };
    bucket.amount = bucket.amount.plus(row.amount);
    bucket.agentAmount = bucket.agentAmount.plus(row.agentAmount);
    bucket.input += row.input;
    bucket.agentInput += row.agentInput;
    bucket.cachedInput += row.cachedInput;
    bucket.output += row.output;
    bucket.runs += 1;
    bucket.calls += row.calls;
    if (row.status !== 'actual') bucket.inexactRuns += 1;
    buckets.set(key, bucket);
  }
  return [...buckets.values()]
    .sort((a, b) => compareText(a.period, b.period) || compareText(a.currency, b.currency))
    .map((bucket) => ({ ...bucket, amount: bucket.amount.toNumber(), agentAmount: bucket.agentAmount.toNumber() }));
}
