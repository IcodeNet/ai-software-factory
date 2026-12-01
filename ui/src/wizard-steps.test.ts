import { describe, expect, it } from 'vitest';
import { keysForStep, nextStepIndex, previousStepIndex, stepState, WIZARD_STEPS } from './wizard-steps';

const [TICKETS, REPO, , AGENT, MODELS, PULL_REQUESTS] = WIZARD_STEPS as [typeof WIZARD_STEPS[number], typeof WIZARD_STEPS[number], typeof WIZARD_STEPS[number], typeof WIZARD_STEPS[number], typeof WIZARD_STEPS[number], typeof WIZARD_STEPS[number], typeof WIZARD_STEPS[number]];
const SCANS = WIZARD_STEPS[6] as typeof WIZARD_STEPS[number];
const CHECK = WIZARD_STEPS[7] as typeof WIZARD_STEPS[number];

describe('WIZARD_STEPS', () => {
  it('should run in a fixed order that ends with the final check', () => {
    expect(WIZARD_STEPS.map((each) => each.id)).toEqual(['tickets', 'repo', 'verify', 'agent', 'models', 'pullrequests', 'scans', 'check']);
  });

  it('should give every step a plain question that ends with a question mark', () => {
    expect(WIZARD_STEPS.map((each) => each.question.endsWith('?'))).toEqual([true, true, true, true, true, true, true, true]);
  });
});

describe('keysForStep', () => {
  it('should hide the script folder when the agent is not scripted', () => {
    expect(keysForStep(AGENT, () => 'codex')).toEqual(['AGENT_RUNNER', 'AGENT_TIMEOUT_MS']);
  });

  it('should show the script folder when the agent is scripted', () => {
    expect(keysForStep(AGENT, (key) => (key === 'AGENT_RUNNER' ? 'scripted' : undefined))).toEqual(['AGENT_RUNNER', 'AGENT_RUNNER_SCRIPT_DIR', 'AGENT_TIMEOUT_MS']);
  });

  it('should hide the Azure fields until Azure DevOps is chosen', () => {
    expect(keysForStep(PULL_REQUESTS, () => 'github')).toEqual(['VCS_PROVIDER', 'VCS_TOKEN']);
  });

  it('should show the Azure fields when Azure DevOps is chosen', () => {
    expect(keysForStep(PULL_REQUESTS, () => 'azure_devops')).toEqual(['VCS_PROVIDER', 'VCS_TOKEN', 'VCS_ORG_URL', 'VCS_PROJECT', 'VCS_REPOSITORY']);
  });
});

describe('keysForStep for scans', () => {
  it('should show only the on switch until scans are turned on', () => {
    expect(keysForStep(SCANS, () => undefined)).toEqual(['SCAN_ENABLED']);
  });

  it('should show every scan setting once scans are turned on', () => {
    expect(keysForStep(SCANS, (key) => (key === 'SCAN_ENABLED' ? 'true' : undefined))).toEqual(['SCAN_ENABLED', 'SCAN_ADAPTERS', 'SCAN_COMMAND', 'SCAN_COMMAND_DIMENSION', 'SCAN_SCHEDULE', 'SCAN_DRY_RUN', 'SCAN_TICKET_PROJECT']);
  });

  it('should stay only the on switch when scans are explicitly off', () => {
    expect(keysForStep(SCANS, () => 'false')).toEqual(['SCAN_ENABLED']);
  });
});

describe('stepState', () => {
  it('should be todo for the tickets step until the webhook secret is set', () => {
    expect([stepState(TICKETS, () => false), stepState(TICKETS, (key) => key === 'WEBHOOK_SECRET')]).toEqual(['todo', 'done']);
  });

  it('should be done for the repository step when either the path or the address is set', () => {
    expect([stepState(REPO, (key) => key === 'REPO_URL'), stepState(REPO, (key) => key === 'REPO_PATH'), stepState(REPO, () => false)]).toEqual(['done', 'done', 'todo']);
  });

  it('should be optional for the models step when nothing is set, so it never blocks', () => {
    expect(stepState(MODELS, () => false)).toBe('optional');
  });

  it('should be final for the last step', () => {
    expect(stepState(CHECK, () => true)).toBe('final');
  });
});

describe('step movement', () => {
  it.each([[0, 1], [6, 7], [7, 7]])('should move forward from %i to %i and stop at the last step', (from, to) => {
    expect(nextStepIndex(from)).toBe(to);
  });

  it.each([[0, 0], [1, 0], [7, 6]])('should move back from %i to %i and stop at the first step', (from, to) => {
    expect(previousStepIndex(from)).toBe(to);
  });
});
