import { describe, expect, it } from 'vitest';
import { definitionToSettings } from './to-settings';
import { planStageFrom, planStageStartupProblems } from './plan-section';

const BASE = { schemaVersion: 1 as const, name: 'acme-widgets' };

describe('planStageFrom', () => {
  it('should leave the stage off when there is no workflows section', () => {
    expect(planStageFrom({ workflows: undefined })).toBeUndefined();
  });

  it('should leave the stage off when the section says enabled false', () => {
    expect(planStageFrom({ ...BASE, workflows: { ticketToPr: { plan: { enabled: false, maxAttempts: 2 } } } })).toBeUndefined();
  });

  it('should give one attempt and no expiry of its own when the stage is on with no other field', () => {
    expect(planStageFrom({ ...BASE, workflows: { ticketToPr: { plan: { enabled: true } } } })).toEqual({ maxAttempts: 1, maxRevisions: 1 });
  });

  it('should give the attempts and the gate expiry when the stage is on with both', () => {
    expect(planStageFrom({ ...BASE, workflows: { ticketToPr: { plan: { enabled: true, maxAttempts: 2, gate: { expiryHours: 48 } } } } })).toEqual({ maxAttempts: 2, maxRevisions: 1, expiryHours: 48 });
  });
});

describe('definitionToSettings with a workflows section', () => {
  it('should produce the same settings as without it, because the section is not an environment setting', () => {
    expect(definitionToSettings({ ...BASE, limits: { gateExpiryHours: 24 }, workflows: { ticketToPr: { plan: { enabled: false, maxAttempts: 2 } } } })).toEqual(definitionToSettings({ ...BASE, limits: { gateExpiryHours: 24 } }));
  });
});

describe('planStageStartupProblems', () => {
  it('should find nothing when the stage is off, even without the token or the ledger', () => {
    expect(planStageStartupProblems({ GATE_APPROVE_TOKEN: undefined, JOB_LEDGER_ENABLED: false }, undefined)).toEqual([]);
  });

  it('should find nothing when the stage is on with the token and the job ledger', () => {
    expect(planStageStartupProblems({ GATE_APPROVE_TOKEN: 'test-gate-approve-token-value', JOB_LEDGER_ENABLED: true }, { maxAttempts: 1, maxRevisions: 1 })).toEqual([]);
  });

  it('should give a Fix line that makes the token once when the stage is on without GATE_APPROVE_TOKEN', () => {
    expect(planStageStartupProblems({ GATE_APPROVE_TOKEN: undefined, JOB_LEDGER_ENABLED: true }, { maxAttempts: 1, maxRevisions: 1 })).toEqual([
      'workflows.ticketToPr.plan.enabled is true in factory.json, but GATE_APPROVE_TOKEN is not set, so no one could approve a plan. Fix: mkdir -p ~/.config/ai-software-factory && { [ -s ~/.config/ai-software-factory/gate_approve_token ] || (umask 077 && openssl rand -hex 32 > ~/.config/ai-software-factory/gate_approve_token); } && export GATE_APPROVE_TOKEN="$(cat ~/.config/ai-software-factory/gate_approve_token)"   # in the shell that starts the gateway; a person approving a plan sends the same value',
    ]);
  });

  it('should give a Fix line that turns the ledger on when the stage is on without the job ledger', () => {
    expect(planStageStartupProblems({ GATE_APPROVE_TOKEN: 'test-gate-approve-token-value', JOB_LEDGER_ENABLED: false }, { maxAttempts: 1, maxRevisions: 1 })).toEqual([
      'workflows.ticketToPr.plan.enabled is true in factory.json, but JOB_LEDGER_ENABLED is not true, so a confirmed plan could be lost in a restart. Fix: npm run factory -- config set JOB_LEDGER_ENABLED=true',
    ]);
  });
});
