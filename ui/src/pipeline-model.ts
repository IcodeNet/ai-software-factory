import type { SettingRow } from './setting-rows';

export type StageControl =
  | { kind: 'locked'; reason: string }
  | { kind: 'switch'; key: string; on: boolean }
  | { kind: 'choice'; key: string; value: string; options: string[] }
  | { kind: 'readonly'; key: string; summary: string }
  /** The plan stage lives in factory.json, so the screen only reads it and offers the block to paste there. */
  | { kind: 'plan'; on: boolean; summary: string; snippet: string; maxRevisions: number };

/** The plan stage as factory.json switches it on (the settings API's `definition.plan`); null when it is off. */
export interface PlanView {
  maxAttempts: number;
  maxRevisions: number;
  /** Null when the definition leaves it to GATE_EXPIRY_HOURS. */
  expiryHours: number | null;
}

/** ADR 0130's defaults, offered in the snippet when the stage is off. */
const PLAN_DEFAULTS = { maxAttempts: 1, maxRevisions: 1 };

function hoursOf(plan: PlanView | null, rows: readonly SettingRow[]): number {
  // Read as the gateway reads it (a number, then a positive whole number), so "1e2" is 100 here as it is there.
  const text = valueOf(rowFor(rows, 'GATE_EXPIRY_HOURS')).trim();
  const fallback = text === '' ? Number.NaN : Number(text);
  return plan?.expiryHours ?? (Number.isInteger(fallback) && fallback > 0 ? fallback : 72);
}

/**
 * The `workflows.ticketToPr.plan` block to paste into factory.json: the values in use, or the defaults switched on.
 * `gate` is written only when the file sets it: without it the gate keeps following GATE_EXPIRY_HOURS, which has no
 * upper limit, while the file accepts 1 to 168 hours.
 */
export function planSnippet(plan: PlanView | null): string {
  const values = plan ?? PLAN_DEFAULTS;
  const gate = plan?.expiryHours == null ? {} : { gate: { expiryHours: plan.expiryHours } };
  const block = { workflows: { ticketToPr: { plan: { enabled: true, maxAttempts: values.maxAttempts, maxRevisions: values.maxRevisions, ...gate } } } };
  return JSON.stringify(block, null, 2);
}

/** "off", or "on: at most N change requests, gate expires after H hours". */
export function planSummary(plan: PlanView | null, rows: readonly SettingRow[]): string {
  if (plan === null) return 'off';
  return `on: at most ${plan.maxRevisions} change request${plan.maxRevisions === 1 ? '' : 's'}, gate expires after ${hoursOf(plan, rows)} hour${hoursOf(plan, rows) === 1 ? '' : 's'}`;
}

/** How many plan gates wait for a person now, from the inbox items of the Dashboard's own source. */
export function waitingPlanGates(items: readonly { kind: string; gateStep?: string }[]): number {
  return items.filter((item) => item.kind === 'gate' && item.gateStep === 'ticket-to-pr/plan').length;
}

/** The label of the dashed arrow back from the gate to the plan stage. */
export function revisionLoopLabel(maxRevisions: number): string {
  return `changes requested, at most ${maxRevisions}`;
}

export interface Stage {
  id: string;
  label: string;
  what: string;
  control: StageControl;
}

const CHANGE_RISK_FALLBACK = ['off', 'note', 'hold'];
const SELF_IMPROVE_FALLBACK = ['draft', 'auto'];

function rowFor(rows: readonly SettingRow[], key: string): SettingRow | undefined {
  return rows.find((row) => row.key === key);
}

function valueOf(row: SettingRow | undefined): string {
  return row?.value ?? row?.default ?? '';
}

function commandCount(text: string): number {
  return text.split(';').filter((part) => part.trim() !== '').length;
}

function commandSummary(row: SettingRow | undefined): string {
  const count = commandCount(valueOf(row));
  return count === 0 ? 'off' : `on (${count} command${count === 1 ? '' : 's'})`;
}

/** The factory's steps in the order they run, with the control each one offers. Steps that keep work safe are locked on. */
export function stagesFrom(rows: readonly SettingRow[], plan: PlanView | null = null): Stage[] {
  const risk = rowFor(rows, 'CHANGE_RISK_MODE');
  const improve = rowFor(rows, 'SELF_IMPROVE_MODE');
  const planControl: StageControl = { kind: 'plan', on: plan !== null, summary: planSummary(plan, rows), snippet: planSnippet(plan), maxRevisions: plan?.maxRevisions ?? 0 };
  return [
    { id: 'triage', label: 'Triage', what: 'Decides if the ticket needs code and which model tier fits.', control: { kind: 'locked', reason: 'Every ticket is triaged.' } },
    { id: 'recall', label: 'Recall', what: 'Looks up lessons from earlier tickets.', control: { kind: 'locked', reason: 'Part of every run.' } },
    { id: 'plan', label: 'Plan', what: 'For webhook tickets: a planner writes a plan, and a person approves it at a gate before any code is written.', control: planControl },
    { id: 'prepare', label: 'Prepare', what: 'Runs set-up commands in the new worktree, such as installing packages.', control: { kind: 'readonly', key: 'PREPARE_COMMANDS', summary: commandSummary(rowFor(rows, 'PREPARE_COMMANDS')) } },
    { id: 'baseline', label: 'Baseline check', what: 'Runs the checks on the untouched branch. If they fail, the ticket is held and no agent runs.', control: { kind: 'switch', key: 'BASELINE_CHECK', on: valueOf(rowFor(rows, 'BASELINE_CHECK')) !== 'false' } },
    { id: 'implement', label: 'Implement', what: 'The coding agent edits the files.', control: { kind: 'locked', reason: 'This is the work itself.' } },
    { id: 'verify', label: 'Verify and review', what: 'Runs the checks, repairs failures, and asks the review gate.', control: { kind: 'locked', reason: 'This is the safety net: nothing unchecked reaches a branch.' } },
    { id: 'risk', label: 'Change risk', what: 'Measures how big and risky the change is.', control: { kind: 'choice', key: 'CHANGE_RISK_MODE', value: valueOf(risk) === '' ? 'off' : valueOf(risk), options: risk?.allowed ?? CHANGE_RISK_FALLBACK } },
    { id: 'delivery', label: 'Delivery check', what: 'Runs extra commands after the commit and before the push.', control: { kind: 'readonly', key: 'DELIVERY_CHECK_COMMANDS', summary: commandSummary(rowFor(rows, 'DELIVERY_CHECK_COMMANDS')) } },
    { id: 'dispatch', label: 'Dispatch', what: 'Pushes the branch and opens a pull request when a provider is set.', control: { kind: 'locked', reason: 'This is how work leaves the factory.' } },
    { id: 'improve', label: 'Self-improvement', what: 'When idle, an agent scan suggests small fixes. draft: you send each one on. auto: each becomes a pull request by itself.', control: { kind: 'choice', key: 'SELF_IMPROVE_MODE', value: valueOf(improve) === '' ? 'draft' : valueOf(improve), options: improve?.allowed ?? SELF_IMPROVE_FALLBACK } },
  ];
}
