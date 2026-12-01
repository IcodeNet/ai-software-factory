import { describe, expect, it } from 'vitest';
import type { RunEvent } from '../ports/run-event';
import { runTrail } from './run-trail';

let seq = 0;
function event(type: RunEvent['type'], step: string | undefined, payload: Record<string, unknown> = {}): RunEvent {
  seq += 1;
  return { seq, id: `e${seq}`, type, runId: 'ticket-to-pr:CHK-1:abcd1234', workflow: 'ticket-to-pr', ...(step === undefined ? {} : { step }), timestamp: '2026-10-30T10:00:00.000Z', payload };
}

describe('runTrail', () => {
  it('should give one entry per step with its last state, in the order the steps ran', () => {
    const trail = runTrail('r', [event('run.started', undefined), event('step.started', 'triage', { attempt: 1, maxAttempts: 1 }), event('step.finished', 'triage', { attempt: 1 }), event('step.started', 'verify', { attempt: 1, maxAttempts: 3 })]);

    expect(trail).toEqual({ runId: 'r', steps: [{ step: 'triage', state: 'passed', attempt: 1, maxAttempts: 1 }, { step: 'verify', state: 'running', attempt: 1, maxAttempts: 3 }] });
  });

  it('should keep the latest try and the fault code and action when a step fails on its last try', () => {
    const fault = { code: 'VERIFY_FAILED', retry: 'after_human', severity: 'error', action: 'Read the failing check.' };
    const trail = runTrail('r', [event('step.started', 'verify', { attempt: 1, maxAttempts: 3 }), event('step.started', 'verify', { attempt: 3, maxAttempts: 3 }), event('step.failed', 'verify', { attempt: 3, maxAttempts: 3, cause: 'failed', fault })]);

    expect(trail).toEqual({ runId: 'r', steps: [{ step: 'verify', state: 'failed', attempt: 3, maxAttempts: 3 }], fault: { code: 'VERIFY_FAILED', action: 'Read the failing check.' } });
  });

  it('should mark a step skipped and a gate as waiting', () => {
    const trail = runTrail('r', [event('step.finished', 'recall', { attempt: 1, skipped: true }), event('gate.waiting', 'approve', { gateId: 'g1' })]);

    expect(trail.steps).toEqual([{ step: 'recall', state: 'skipped', attempt: 1 }, { step: 'approve', state: 'waiting' }]);
  });

  it('should keep one review per try on the step, with each reviewer verdict', () => {
    const rejected = { provider: 'agent:reviewer+agent:verifier', approved: false, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: false, findings: 2 }] };
    const approved = { provider: 'agent:reviewer+agent:verifier', approved: true, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: true, findings: 0 }] };
    const trail = runTrail('r', [event('step.started', 'verify', { attempt: 1, maxAttempts: 3 }), event('step.failed', 'verify', { attempt: 1, maxAttempts: 3, cause: 'failed', review: rejected }), event('step.started', 'verify', { attempt: 2, maxAttempts: 3 }), event('step.finished', 'verify', { attempt: 2, review: approved })]);

    expect(trail.steps[0]?.reviews).toEqual([
      { attempt: 1, ...rejected },
      { attempt: 2, ...approved },
    ]);
  });

  it('should drop the fault of an earlier try when a later try of the same step passed', () => {
    const fault = { code: 'REVIEW_REJECTED', retry: 'after_backoff', severity: 'warning', action: 'Read the findings.' };
    const trail = runTrail('r', [event('step.failed', 'verify', { attempt: 1, maxAttempts: 3, cause: 'failed', fault }), event('step.started', 'verify', { attempt: 2, maxAttempts: 3 }), event('step.finished', 'verify', { attempt: 2 })]);

    expect(trail.fault).toBeUndefined();
  });

  it('should drop a review of the wrong shape and keep the step', () => {
    const trail = runTrail('r', [event('step.finished', 'verify', { attempt: 1, review: { provider: 7 } })]);

    expect(trail.steps).toEqual([{ step: 'verify', state: 'passed', attempt: 1 }]);
  });

  it('should give no steps and no fault for a run with no step events', () => {
    expect(runTrail('r', [event('run.started', undefined), event('run.finished', undefined)])).toEqual({ runId: 'r', steps: [] });
  });
});
