import type { SettingRow } from './setting-rows';

export type StageControl =
  | { kind: 'locked'; reason: string }
  | { kind: 'switch'; key: string; on: boolean }
  | { kind: 'choice'; key: string; value: string; options: string[] }
  | { kind: 'readonly'; key: string; summary: string };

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
export function stagesFrom(rows: readonly SettingRow[]): Stage[] {
  const risk = rowFor(rows, 'CHANGE_RISK_MODE');
  const improve = rowFor(rows, 'SELF_IMPROVE_MODE');
  return [
    { id: 'triage', label: 'Triage', what: 'Decides if the ticket needs code and which model tier fits.', control: { kind: 'locked', reason: 'Every ticket is triaged.' } },
    { id: 'recall', label: 'Recall', what: 'Looks up lessons from earlier tickets.', control: { kind: 'locked', reason: 'Part of every run.' } },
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
