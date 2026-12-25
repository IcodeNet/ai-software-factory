import { redactText } from '../events/redact';
import { type ScorerTally, tallyScores } from '../scorers/scorers';
import { differences, type Golden, type LoadedGolden, PINNED_KEYS, replayGolden, type ReplayResult } from './golden';

/** One factory setup to compare: the defaults, a factory.json, or a few settings laid over the defaults. */
export interface BenchConfig {
  label: string;
  source: 'defaults' | 'definition' | 'overlay';
  /** The definition file, for a Fix line. */
  file?: string;
  settings: Record<string, string>;
}

export interface BenchTicket {
  file: string;
  /** The pipeline outcome, or `failed` when the run threw (as the gateway queue marks a job that throws). */
  status: string;
  /** True when the outcome is exactly what the golden file expects; a different setup can differ on purpose. */
  matched: boolean;
  differences: string[];
  steps: number;
  attempts: number;
  /** The run waited at a human gate, or ended blocked (a change-risk hold, a hook or a setup check), so a person must act. */
  stoppedForPerson: boolean;
  cost: ReplayResult['cost'];
  /** Run-level scorer grades (ADR 0138); empty when no scorer is enabled. */
  scores: ReplayResult['scores'];
  /** Why the run threw, masked; only on a `failed` ticket. */
  error?: string;
}

export interface BenchRow {
  label: string;
  source: BenchConfig['source'];
  /** Settings the config names that the offline run keeps fixed, so they had no effect. */
  ignored: string[];
  matched: number;
  total: number;
  /** Tickets that ended with a pull request or a pushed branch. */
  delivered: number;
  steps: number;
  attempts: number;
  /** Tickets with `stoppedForPerson`. */
  stoppedForPerson: number;
  /** Tickets whose run threw, so they have no outcome; the rest of the setup still ran. */
  failed: number;
  /** Null when no run reported a cost; mixed currencies are not added up and also give null. */
  cost: ReplayResult['cost'];
  /** Per scorer, how many of this setup's runs passed; empty when no scorer is enabled. */
  scorers: ScorerTally[];
  tickets: BenchTicket[];
}

export interface BenchReport {
  /** ISO-8601 in UTC; kept so saved reports can be put in order. */
  ranAt: string;
  goldenDir: string;
  /** Always false: this version runs only the offline scripted runner. */
  live: false;
  configs: BenchRow[];
}

const PINNED = new Set<string>(PINNED_KEYS);

function sumCost(tickets: readonly BenchTicket[]): ReplayResult['cost'] {
  const costs = tickets.flatMap((ticket) => (ticket.cost === null ? [] : [ticket.cost]));
  const currency = costs[0]?.currency;
  if (currency === undefined || costs.some((cost) => cost.currency !== currency)) return null;
  return { amount: Math.round(costs.reduce((total, cost) => total + cost.amount, 0) * 1e6) / 1e6, currency };
}

/** The error text is masked (the run-event redactor) and put on one line, because it can quote ticket or agent text. */
export function failureMessage(error: unknown): string {
  return redactText(error instanceof Error ? error.message : 'unknown error').replace(/\s+/g, ' ').trim();
}

/** A ticket whose run threw is recorded as `failed` for this setup, so the other tickets and setups still run. */
async function benchTicket(name: string, golden: Golden, settings: Record<string, string>): Promise<BenchTicket> {
  let result: ReplayResult;
  try {
    result = await replayGolden(golden, settings);
  } catch (error) {
    const message = failureMessage(error);
    return { file: name, status: 'failed', matched: false, differences: [`status: expected ${JSON.stringify(golden.expected.status)}, got "failed"`, `error: ${message}`], steps: 0, attempts: 0, stoppedForPerson: false, cost: null, scores: [], error: message };
  }
  const diff = differences(golden.expected, result.observed);
  return {
    file: name,
    status: result.observed.status,
    matched: diff.length === 0,
    differences: diff,
    steps: result.steps,
    attempts: result.observed.attempts ?? 0,
    stoppedForPerson: result.gateWaits > 0 || result.observed.status === 'blocked' || result.observed.status === 'awaiting_review',
    cost: result.cost,
    scores: result.scores,
  };
}

/** Runs every golden ticket under each config, one after another, so the figures do not depend on timing. */
export async function runBench(configs: readonly BenchConfig[], files: readonly LoadedGolden[], goldenDir: string, now: () => Date = () => new Date()): Promise<BenchReport> {
  const ranAt = now().toISOString();
  const rows: BenchRow[] = [];
  for (const config of configs) {
    const tickets: BenchTicket[] = [];
    for (const file of files) tickets.push(await benchTicket(file.name, file.golden, config.settings));
    rows.push({
      label: config.label,
      source: config.source,
      ignored: Object.keys(config.settings).filter((key) => PINNED.has(key)),
      matched: tickets.filter((ticket) => ticket.matched).length,
      total: tickets.length,
      delivered: tickets.filter((ticket) => ticket.status === 'pr_created' || ticket.status === 'branch_pushed').length,
      steps: tickets.reduce((total, ticket) => total + ticket.steps, 0),
      attempts: tickets.reduce((total, ticket) => total + ticket.attempts, 0),
      stoppedForPerson: tickets.filter((ticket) => ticket.stoppedForPerson).length,
      failed: tickets.filter((ticket) => ticket.status === 'failed').length,
      cost: sumCost(tickets),
      scorers: tallyScores(tickets.flatMap((ticket) => ticket.scores)),
      tickets,
    });
  }
  return { ranAt, goldenDir, live: false, configs: rows };
}
