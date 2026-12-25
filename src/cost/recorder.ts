import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentUsage } from '../ports/agent-runner';
import type { Completion } from '../ports/model';
import { findPrice, priceOf, type Pricing } from './pricing';

/**
 * Rough token count for providers that report no usage: about four characters per token for English text and code.
 * It is a documented guess, not a tokenizer, so any run that used it is marked `estimated`.
 */
export const CHARS_PER_TOKEN = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** actual: every call reported usage and had a price. estimated: some tokens were guessed. unknown: some call had no price. */
export type CostStatus = 'actual' | 'estimated' | 'unknown';

/** Key names avoid "token", because the run-event redactor drops any key that contains it. */
export interface RunCost {
  status: CostStatus;
  currency: string;
  /** Sum over priced calls only; unpriced calls add nothing. */
  amount: number;
  input: number;
  output: number;
  calls: number;
  estimatedCalls: number;
  unpricedCalls: number;
  /** The part of `amount` and `calls` that coding-agent runs added; the rest is the gateway's own model calls. */
  agentAmount: number;
  agentCalls: number;
  /** Agent input served from the provider's cache, in tokens; part of `input`. Not named `*Tokens`: the event redactor masks such keys. */
  cachedInput: number;
  /** All agent input in tokens, cached or not; with `cachedInput` it gives the cache hit rate. */
  agentInput: number;
}

interface RunBinding {
  runId: string;
  open: boolean;
}

function statusOf(run: RunCost): CostStatus {
  if (run.unpricedCalls > 0) return 'unknown';
  return run.estimatedCalls > 0 ? 'estimated' : 'actual';
}

/** Oldest open runs are dropped past this, so runs that never finish cannot grow memory without bound. */
const MAX_OPEN_RUNS = 500;

/**
 * Adds up model calls per workflow run, in memory. A run is bound to the async context that emitted `run.started`,
 * so every model call awaited inside that run is attributed to it. Calls made outside any run are not counted.
 */
export class CostRecorder {
  private readonly context = new AsyncLocalStorage<RunBinding>();
  private readonly runs = new Map<string, RunCost>();

  constructor(private readonly pricing: Pricing) {}

  /** Binds the current async context to the run. Called from the event sink on `run.started`. */
  bindRun(runId: string): void {
    if (this.runs.size >= MAX_OPEN_RUNS) {
      const oldest = this.runs.keys().next().value;
      if (oldest !== undefined) this.runs.delete(oldest);
    }
    this.runs.set(runId, { status: 'actual', currency: this.pricing.currency, amount: 0, input: 0, output: 0, calls: 0, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 });
    this.context.enterWith({ runId, open: true });
  }

  /**
   * Counts the model calls `work` awaits as one run of their own, for work outside any workflow run (the improvement
   * report's model step). Unlike bindRun it leaves the caller's async context unchanged; read the totals with `finish`.
   */
  async runIn<T>(runId: string, work: () => Promise<T>): Promise<T> {
    this.runs.set(runId, { status: 'actual', currency: this.pricing.currency, amount: 0, input: 0, output: 0, calls: 0, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 });
    const binding: RunBinding = { runId, open: true };
    try {
      return await this.context.run(binding, work);
    } finally {
      binding.open = false;
    }
  }

  private openRun(): RunCost | undefined {
    const binding = this.context.getStore();
    return binding?.open ? this.runs.get(binding.runId) : undefined;
  }

  record(prompt: string, completion: Completion): void {
    const run = this.openRun();
    if (!run) return;
    const reported = completion.usage;
    const input = reported?.inputTokens ?? estimateTokens(prompt);
    const output = reported?.outputTokens ?? estimateTokens(completion.text);
    const price = findPrice(this.pricing, completion.provider, completion.model);
    run.calls += 1;
    run.input += input;
    run.output += output;
    if (!reported) run.estimatedCalls += 1;
    if (price) run.amount += priceOf(price, this.pricing.per, input, output);
    else run.unpricedCalls += 1;
    run.status = statusOf(run);
  }

  /**
   * One coding-agent run. The price list wins, so every amount stays in its currency. With no entry, the agent's own
   * US-dollar figure is used only when the price list is in USD, and the call counts as estimated; otherwise it is
   * unpriced. Cache tokens are charged at the input price, which can overstate the bill.
   */
  recordAgent(usage: AgentUsage): void {
    const run = this.openRun();
    if (!run) return;
    const input = usage.inputTokens + usage.cacheTokens;
    const price = findPrice(this.pricing, usage.provider, usage.model);
    const reportedInListCurrency = usage.reportedUsd !== undefined && this.pricing.currency === 'USD' ? usage.reportedUsd : undefined;
    const amount = price ? priceOf(price, this.pricing.per, input, usage.outputTokens) : reportedInListCurrency;
    run.calls += 1;
    run.agentCalls += 1;
    run.input += input;
    run.cachedInput += usage.cacheTokens;
    run.agentInput += input;
    run.output += usage.outputTokens;
    if (amount === undefined) run.unpricedCalls += 1;
    else {
      run.amount += amount;
      run.agentAmount += amount;
      if (!price) run.estimatedCalls += 1;
    }
    run.status = statusOf(run);
  }

  /** Returns the run's totals and forgets it. Later calls in the same context are no longer counted. */
  finish(runId: string): RunCost | undefined {
    const run = this.runs.get(runId);
    this.runs.delete(runId);
    const binding = this.context.getStore();
    if (binding?.runId === runId) binding.open = false;
    return run;
  }
}
