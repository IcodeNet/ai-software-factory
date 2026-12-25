import { describe, expect, it } from 'vitest';
import { planSnippet, revisionLoopLabel, stagesFrom, waitingPlanGates, type PlanView } from './pipeline-model';
import SNIPPETS from './__fixtures__/plan-snippets.json';
import type { SettingRow } from './setting-rows';

function row(key: string, value: string | null, extra: Partial<SettingRow> = {}): SettingRow {
  return { key, description: '', secret: false, value, isSet: value !== null, default: null, type: 'string', ...extra };
}

describe('stagesFrom', () => {
  it('should list the stages in the order they run', () => {
    expect(stagesFrom([]).map((stage) => stage.id)).toEqual(['triage', 'recall', 'plan', 'prepare', 'baseline', 'implement', 'verify', 'risk', 'delivery', 'dispatch', 'improve']);
  });

  it('should lock triage, recall, implement, verify and dispatch on', () => {
    const locked = stagesFrom([]).filter((stage) => stage.control.kind === 'locked').map((stage) => stage.id);

    expect(locked).toEqual(['triage', 'recall', 'implement', 'verify', 'dispatch']);
  });

  it('should show the baseline check on when the setting is missing, because on is the default', () => {
    expect(stagesFrom([]).find((stage) => stage.id === 'baseline')?.control).toEqual({ kind: 'switch', key: 'BASELINE_CHECK', on: true });
  });

  it('should show the baseline check off when the setting is false', () => {
    expect(stagesFrom([row('BASELINE_CHECK', 'false')]).find((stage) => stage.id === 'baseline')?.control).toEqual({ kind: 'switch', key: 'BASELINE_CHECK', on: false });
  });

  it('should show the baseline check on when the setting is true', () => {
    expect(stagesFrom([row('BASELINE_CHECK', 'true')]).find((stage) => stage.id === 'baseline')?.control).toEqual({ kind: 'switch', key: 'BASELINE_CHECK', on: true });
  });

  it('should show change risk as a choice with the current value', () => {
    const control = stagesFrom([row('CHANGE_RISK_MODE', 'note', { allowed: ['off', 'note', 'hold'] })]).find((stage) => stage.id === 'risk')?.control;

    expect(control).toEqual({ kind: 'choice', key: 'CHANGE_RISK_MODE', value: 'note', options: ['off', 'note', 'hold'] });
  });

  it('should show change risk as off with three options when the setting is missing', () => {
    const control = stagesFrom([]).find((stage) => stage.id === 'risk')?.control;

    expect(control).toEqual({ kind: 'choice', key: 'CHANGE_RISK_MODE', value: 'off', options: ['off', 'note', 'hold'] });
  });

  it('should summarise the prepare commands as off when none are set', () => {
    expect(stagesFrom([]).find((stage) => stage.id === 'prepare')?.control).toEqual({ kind: 'readonly', key: 'PREPARE_COMMANDS', summary: 'off' });
  });

  it('should count the prepare commands when some are set', () => {
    const control = stagesFrom([row('PREPARE_COMMANDS', 'npm ci; npm run build;')]).find((stage) => stage.id === 'prepare')?.control;

    expect(control).toEqual({ kind: 'readonly', key: 'PREPARE_COMMANDS', summary: 'on (2 commands)' });
  });

  it('should say one command in the singular', () => {
    const control = stagesFrom([row('DELIVERY_CHECK_COMMANDS', 'licence-scan')]).find((stage) => stage.id === 'delivery')?.control;

    expect(control).toEqual({ kind: 'readonly', key: 'DELIVERY_CHECK_COMMANDS', summary: 'on (1 command)' });
  });

  it('should offer no switch for prepare or delivery check, because turning one off would delete its commands', () => {
    const kinds = stagesFrom([]).filter((stage) => stage.id === 'prepare' || stage.id === 'delivery').map((stage) => stage.control.kind);

    expect(kinds).toEqual(['readonly', 'readonly']);
  });

  it('should offer draft and auto for self-improvement and start on draft when nothing is set', () => {
    expect(stagesFrom([]).at(-1)?.control).toEqual({ kind: 'choice', key: 'SELF_IMPROVE_MODE', value: 'draft', options: ['draft', 'auto'] });
  });
});

describe('the plan stage', () => {
  const ON = { maxAttempts: 2, maxRevisions: 2, expiryHours: 48 };

  it('should read off and offer the defaults switched on when factory.json does not turn it on', () => {
    expect(stagesFrom([row('GATE_EXPIRY_HOURS', '24')]).find((stage) => stage.id === 'plan')?.control).toEqual({ kind: 'plan', on: false, summary: 'off', maxRevisions: 0, snippet: planSnippet(null) });
  });

  it('should give the defaults with no gate block in the snippet when the stage is off, so the gate keeps GATE_EXPIRY_HOURS', () => {
    expect(JSON.parse(planSnippet(null))).toEqual({ workflows: { ticketToPr: { plan: { enabled: true, maxAttempts: 1, maxRevisions: 1 } } } });
  });

  it('should leave the gate block out when the file sets no expiry, even when GATE_EXPIRY_HOURS is past what the file accepts', () => {
    expect(JSON.parse(planSnippet({ maxAttempts: 1, maxRevisions: 1, expiryHours: null }))).toEqual({ workflows: { ticketToPr: { plan: { enabled: true, maxAttempts: 1, maxRevisions: 1 } } } });
  });

  it('should read the change requests and the gate expiry when factory.json turns it on', () => {
    expect(stagesFrom([], ON).find((stage) => stage.id === 'plan')?.control).toMatchObject({ kind: 'plan', on: true, summary: 'on: at most 2 change requests, gate expires after 48 hours', maxRevisions: 2 });
  });

  it('should fall back to GATE_EXPIRY_HOURS when the plan section sets no expiry', () => {
    expect(stagesFrom([row('GATE_EXPIRY_HOURS', '72')], { maxAttempts: 1, maxRevisions: 1, expiryHours: null }).find((stage) => stage.id === 'plan')?.control).toMatchObject({ summary: 'on: at most 1 change request, gate expires after 72 hours' });
  });

  it('should read GATE_EXPIRY_HOURS as the gateway does when the value is written as 1e2', () => {
    expect(stagesFrom([row('GATE_EXPIRY_HOURS', '1e2')], { maxAttempts: 1, maxRevisions: 1, expiryHours: null }).find((stage) => stage.id === 'plan')?.control).toMatchObject({ summary: 'on: at most 1 change request, gate expires after 100 hours' });
  });

  it('should copy the values in use when the stage is on', () => {
    expect(JSON.parse(planSnippet(ON))).toEqual({ workflows: { ticketToPr: { plan: { enabled: true, maxAttempts: 2, maxRevisions: 2, gate: { expiryHours: 48 } } } } });
  });

  it('should count only the plan gates waiting in the inbox', () => {
    expect(waitingPlanGates([{ kind: 'gate', gateStep: 'ticket-to-pr/plan' }, { kind: 'gate', gateStep: 'defect-responder/gate' }, { kind: 'quarantined' }, { kind: 'gate', gateStep: 'ticket-to-pr/plan' }])).toBe(2);
  });

  it('should label the loop back with the change request limit', () => {
    expect(revisionLoopLabel(2)).toBe('changes requested, at most 2');
  });

  it.each(SNIPPETS.map((each) => [each.state, each.plan, each.snippet]))('should give the block src/ui/plan-snippet.test.ts checks against the schema when the stage is %s', (_state, plan, snippet) => {
    expect(JSON.parse(planSnippet(plan as PlanView | null))).toEqual(snippet);
  });
});
