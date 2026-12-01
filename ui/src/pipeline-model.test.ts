import { describe, expect, it } from 'vitest';
import { stagesFrom } from './pipeline-model';
import type { SettingRow } from './setting-rows';

function row(key: string, value: string | null, extra: Partial<SettingRow> = {}): SettingRow {
  return { key, description: '', secret: false, value, isSet: value !== null, default: null, type: 'string', ...extra };
}

describe('stagesFrom', () => {
  it('should list the stages in the order they run', () => {
    expect(stagesFrom([]).map((stage) => stage.id)).toEqual(['triage', 'recall', 'prepare', 'baseline', 'implement', 'verify', 'risk', 'delivery', 'dispatch', 'improve']);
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
