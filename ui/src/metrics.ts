import { z } from 'zod';

const stepSchema = z.object({ medianMinutes: z.number(), p90Minutes: z.number(), runs: z.number() });
const costlySchema = z.object({ runId: z.string(), ticket: z.string(), title: z.string().nullable(), amount: z.number(), link: z.string().nullable() });

const summarySchema = z.object({
  window: z.object({ days: z.number() }),
  autonomy: z.object({ finished: z.number(), handsOff: z.number(), rate: z.number().nullable() }).nullable(),
  interventions: z.object({ gateDecisions: z.number().nullable(), quarantines: z.number().nullable(), resumes: z.number().nullable() }),
  cycleTime: z.object({ medianMinutes: z.number().nullable(), steps: z.record(z.string(), stepSchema) }),
  cost: z.object({ currency: z.string(), medianPerDeliveredChange: z.number().nullable(), mostExpensive: z.array(costlySchema) }).nullable(),
  reasons: z.record(z.string(), z.string()),
});

export type MetricsView = z.infer<typeof summarySchema>;

/** Reads the gateway answer defensively: a wrong shape gives undefined, never a thrown error. */
export function metricsFromResponse(body: unknown): MetricsView | undefined {
  const parsed = summarySchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

export function percentText(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

/** Minutes up to 90, then hours, always with the unit spelled out. */
export function durationText(minutes: number): string {
  if (minutes < 1) return 'under 1 minute';
  if (minutes < 90) return `${Math.round(minutes)} minute${Math.round(minutes) === 1 ? '' : 's'}`;
  return `${(minutes / 60).toFixed(1)} hours`;
}

/** Two decimals, or two significant figures for amounts under one cent, so a cheap run does not read as 0.00. */
export function moneyText(amount: number, currency: string): string {
  return `${amount > 0 && amount < 0.01 ? amount.toPrecision(2) : amount.toFixed(2)} ${currency}`;
}

/** "3 gate decisions, 1 resume and 2 runs stopped for a person"; a kind that is not known is left out. */
export function interventionsText(counts: MetricsView['interventions']): string {
  const parts = [
    counts.gateDecisions === null ? undefined : `${counts.gateDecisions} gate decision${counts.gateDecisions === 1 ? '' : 's'}`,
    counts.resumes === null ? undefined : `${counts.resumes} resume${counts.resumes === 1 ? '' : 's'}`,
    counts.quarantines === null ? undefined : `${counts.quarantines} run${counts.quarantines === 1 ? '' : 's'} stopped for a person`,
  ].filter((part): part is string => part !== undefined);
  return parts.length < 2 ? (parts[0] ?? 'not known') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1] ?? ''}`;
}

/** All known interventions added up; null when no kind is known. */
export function interventionTotal(counts: MetricsView['interventions']): number | null {
  const known = [counts.gateDecisions, counts.resumes, counts.quarantines].filter((count): count is number => count !== null);
  return known.length === 0 ? null : known.reduce((sum, count) => sum + count, 0);
}

/** Only a web address becomes a link; anything else in the result line stays text. */
export function isWebLink(value: string): boolean {
  return /^https?:\/\//.test(value);
}

export const STEP_LABEL: Record<string, string> = {
  triage: 'Triage (read and sort the ticket)',
  recall: 'Recall (look up past lessons)',
  plan: 'Plan (write a plan first)',
  implement: 'Implement (the agent writes the change)',
  verify: 'Verify (tests, build, review and repairs)',
  dispatch: 'Dispatch (push and open the pull request)',
};
