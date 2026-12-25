import { describe, expect, it } from 'vitest';
import { classifyStop, FAULT_CODES } from './taxonomy';

describe('classifyStop', () => {
  it.each([
    ['idle_timeout', 'step verify was idle for 5000ms', 'STEP_IDLE', 'after_backoff'],
    ['failed', 'workspace preparation failed: npm ci exited 1', 'PREPARE_FAILED', 'after_human'],
    ['failed', 'delivery check failed: $ licence-scan\nGPL found', 'DELIVERY_CHECK_FAILED', 'after_human'],
    ['failed', 'baseline check failed: 1 test failed', 'BASELINE_RED', 'after_human'],
    ['blocked', 'change risk is high: touches 20 files', 'CHANGE_RISK_HELD', 'after_human'],
    ['blocked', 'paused at gate g1', 'GATE_WAITING', 'after_human'],
    ['failed', 'plan gate expired at gate ticket-to-pr:PROJ-1:abcd1234: no one answered in time, so the run ended with no branch', 'GATE_EXPIRED', 'after_human'],
    ['failed', 'agent run failed: codex could not start: ENOENT', 'AGENT_NOT_STARTED', 'after_human'],
    ['failed', 'agent run timed out: codex ran past 600000ms', 'AGENT_TIMED_OUT', 'after_backoff'],
    ['failed', 'agent run failed: codex exited with 1: boom', 'AGENT_FAILED', 'after_backoff'],
    ['failed', 'the change to push is not the change the review approved: a file changed after the review', 'REVIEWED_CHANGE_MOVED', 'after_human'],
    ['failed', 'agent run failed: spending limit reached: 1.00 of 0.50 USD spent this day. Fix: raise COST_LIMIT, or wait for the next day', 'COST_LIMIT_REACHED', 'after_human'],
    ['failed', 'no progress: verification failed the same way twice in a row (fingerprint ab12)', 'NO_PROGRESS', 'after_human'],
    ['failed', 'verification failure classified as unfixable', 'VERIFY_UNFIXABLE', 'after_human'],
    ['failed', 'verification still failing after 3 attempt(s)', 'VERIFY_FAILING', 'after_human'],
    ['failed', 'review gate rejected the change: missing null check', 'REVIEW_REJECTED', 'after_human'],
    ['blocked', 'protected-paths: touches infra/', 'HOOK_BLOCKED', 'after_human'],
  ] as const)('should give %s stop "%s" the code %s with retry rule %s', (cause, reason, code, retry) => {
    expect(classifyStop(cause, reason)).toMatchObject({ code, retry });
  });

  it('should give an unknown failure the UNCLASSIFIED code and ask a person to read the log', () => {
    expect(classifyStop('failed', 'something new')).toMatchObject({ code: 'UNCLASSIFIED', retry: 'after_human', severity: 'error' });
  });

  it('should never copy the reason text into the fault', () => {
    expect(JSON.stringify(classifyStop('failed', 'agent run failed: key sk-invented-should-not-leak'))).not.toContain('sk-invented');
  });

  it('should give the same fault for the same stop each time', () => {
    expect(classifyStop('failed', 'verification still failing after 3 attempt(s)')).toBe(classifyStop('failed', 'verification still failing after 2 attempt(s)'));
  });

  it('should list 19 distinct codes', () => {
    expect(new Set(FAULT_CODES).size).toBe(19);
  });

  it('should tell a person to resume when verification keeps failing', () => {
    expect(classifyStop('failed', 'verification still failing after 3 attempt(s)').action).toBe('A person fixes the quarantine branch, then resumes the ticket.');
  });
});
