import { Decimal } from 'decimal.js';

export interface CostBucket {
  period: string;
  currency: string;
  amount: number;
  /** The part of `amount` that coding agents spent. */
  agentAmount: number;
  runs: number;
  inexactRuns: number;
}

/** Tokens, not money: whole-number counts, so plain addition is exact. */
export interface CacheUse {
  agentInput: number;
  cachedInput: number;
}

/** Share of agent input served from the provider's cache, rounded down; empty when no agent input was recorded. */
export function cacheLine(buckets: readonly Partial<CacheUse>[]): string {
  const all = buckets.reduce((sum, bucket) => sum + (bucket.agentInput ?? 0), 0);
  const cached = buckets.reduce((sum, bucket) => sum + (bucket.cachedInput ?? 0), 0);
  if (all === 0) return '';
  return `Agent cache hits: ${Math.floor((cached * 100) / all)}% of agent input (${cached} of ${all} tokens).`;
}

export interface CostTotals {
  currency: string;
  total: string;
  agents: string;
  models: string;
  runs: number;
  inexactRuns: number;
}

/** Adds as Decimal so a total of many small amounts does not drift; one currency per summary, as the price list has. */
export function costTotals(buckets: readonly CostBucket[]): CostTotals {
  const total = buckets.reduce((sum, bucket) => sum.plus(bucket.amount), new Decimal(0));
  const agents = buckets.reduce((sum, bucket) => sum.plus(bucket.agentAmount ?? 0), new Decimal(0));
  return {
    currency: buckets[0]?.currency ?? '',
    total: total.toFixed(2),
    agents: agents.toFixed(2),
    models: total.minus(agents).toFixed(2),
    runs: buckets.reduce((sum, bucket) => sum + bucket.runs, 0),
    inexactRuns: buckets.reduce((sum, bucket) => sum + bucket.inexactRuns, 0),
  };
}

/** One bar per period, split into the agents' part and the gateway's own model calls. */
export function chartRows(buckets: readonly CostBucket[]): Array<{ period: string; agents: number; models: number }> {
  return buckets.map((bucket) => ({ period: bucket.period, agents: bucket.agentAmount ?? 0, models: new Decimal(bucket.amount).minus(bucket.agentAmount ?? 0).toNumber() }));
}

export interface SpendLimit {
  spent: number;
  limit: number;
  currency: string;
  period: string;
  reached: boolean;
}

/** One plain line for the Cost screen; the percentage is capped at 100 so a small overshoot does not read as 103%. */
export function limitLine(limit: SpendLimit): string {
  const share = Math.min(100, Math.round((limit.spent / limit.limit) * 100));
  const head = `Spending limit: ${limit.spent.toFixed(2)} of ${limit.limit.toFixed(2)} ${limit.currency} this ${limit.period} (${share}%).`;
  return limit.reached ? `${head} Reached: no new agent run starts until the next ${limit.period}.` : head;
}
