import { z } from 'zod';

const stepSchema = z.object({ workflow: z.string(), step: z.string(), medianMinutes: z.number(), p90Minutes: z.number(), runs: z.number() });
const costlySchema = z.object({ runId: z.string(), ticket: z.string(), title: z.string().nullable(), amount: z.number(), link: z.string().nullable() });

const scorerSchema = z.object({ id: z.string(), graded: z.number(), passed: z.number(), passRate: z.number() });

const summarySchema = z.object({
  window: z.object({ days: z.number() }),
  autonomy: z.object({ finished: z.number(), handsOff: z.number(), rate: z.number().nullable() }).nullable(),
  interventions: z.object({ gateDecisions: z.number().nullable(), quarantines: z.number().nullable(), resumes: z.number().nullable(), resends: z.number().nullable(), steers: z.number().nullable() }),
  cycleTime: z.object({ medianMinutes: z.number().nullable(), steps: z.array(stepSchema) }),
  partialBecause: z.array(z.string()),
  cost: z.object({ currency: z.string(), medianPerDeliveredChange: z.number().nullable(), mostExpensive: z.array(costlySchema) }).nullable(),
  reasons: z.record(z.string(), z.string()),
  /** Missing from a gateway older than ADR 0138, so it defaults to none. */
  scorers: z.array(scorerSchema).default([]),
});

export type MetricsView = z.infer<typeof summarySchema>;

/** Reads the gateway answer defensively: a wrong shape gives undefined, never a thrown error. */
export function metricsFromResponse(body: unknown): MetricsView | undefined {
  const parsed = summarySchema.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/** What each run-level scorer (ADR 0138) checks, in plain words; an unknown id is shown as it is. */
export const SCORER_LABEL: Record<string, string> = {
  'verify-first-try': 'Checks passed on the first try',
  'review-rejections': 'Review approved without sending the change back',
  'attempts-used': 'Finished with attempts to spare',
  'change-size': 'Change kept small (low change risk)',
};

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

/** "2 decisions at a gate, 1 steering note, 1 resume, 1 ticket sent again and 3 runs stopped for a person"; a kind that is not known is left out. */
export function interventionsText(counts: MetricsView['interventions']): string {
  const kind = (count: number | null, one: string, many: string): string | undefined => (count === null ? undefined : `${count} ${count === 1 ? one : many}`);
  const parts = [
    kind(counts.gateDecisions, 'decision at a gate', 'decisions at a gate'),
    kind(counts.steers, 'steering note', 'steering notes'),
    kind(counts.resumes, 'resume', 'resumes'),
    kind(counts.resends, 'ticket sent again', 'tickets sent again'),
    kind(counts.quarantines, 'run stopped for a person', 'runs stopped for a person'),
  ].filter((part): part is string => part !== undefined);
  return parts.length < 2 ? (parts[0] ?? 'not known') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1] ?? ''}`;
}

/** All known kinds added up; null when no kind is known. */
export function interventionTotal(counts: MetricsView['interventions']): number | null {
  const known = [counts.gateDecisions, counts.steers, counts.resumes, counts.resends, counts.quarantines].filter((count): count is number => count !== null);
  return known.length === 0 ? null : known.reduce((sum, count) => sum + count, 0);
}

/** Only a web address becomes a link; anything else in the result line stays text. */
export function isWebLink(value: string): boolean {
  return /^https?:\/\//.test(value);
}

export const WORKFLOW_LABEL: Record<string, string> = { 'ticket-to-pr': 'Ticket', 'defect-responder': 'Defect', 'risk-capture': 'Risk capture' };

/** Keyed `<workflow>/<step>`, because two workflows can use the same step name for different work. */
const STEP_LABEL: Record<string, string> = {
  'ticket-to-pr/triage': 'Triage (read and sort the ticket)',
  'ticket-to-pr/recall': 'Recall (look up past lessons)',
  'ticket-to-pr/plan': 'Plan (write a plan first)',
  'ticket-to-pr/implement': 'Implement (the agent writes the change)',
  'ticket-to-pr/verify': 'Verify (tests, build, review and repairs)',
  'ticket-to-pr/dispatch': 'Dispatch (push and open the pull request)',
  'defect-responder/triage': 'Triage (read and sort the defect)',
  'defect-responder/retrieve': 'Retrieve (find related docs and past lessons)',
  'defect-responder/diagnose': 'Diagnose (work out the likely cause)',
  'defect-responder/assign': 'Assign (name an owner)',
  'defect-responder/suggest': 'Suggest (propose a fix)',
  'defect-responder/gate': 'Gate (a person approves the fix; time spent waiting is not counted)',
  'defect-responder/fix': 'Fix (make the approved change)',
  'risk-capture/scan': 'Scan (collect risk signals)',
  'risk-capture/signal-review': 'Signal review (a person picks the signals to score)',
  'risk-capture/score': 'Score (rate each risk)',
  'risk-capture/draft': 'Draft (write ticket drafts)',
  'risk-capture/ticket-review': 'Ticket review (a person picks the drafts to create)',
  'risk-capture/create': 'Create (make the tickets in the tracker)',
};

export function stepLabel(workflow: string, step: string): string {
  return STEP_LABEL[`${workflow}/${step}`] ?? `Step "${step}"`;
}

export function workflowLabel(workflow: string): string {
  return WORKFLOW_LABEL[workflow] ?? `Workflow "${workflow}"`;
}
