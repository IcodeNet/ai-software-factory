import { describe, expect, it } from 'vitest';
import { deliversChange, finalStateOf, isAwaitingReviewJob, isDeliveredJob, resultOf, writeBackText } from './job-result';

const PR = { status: 'completed', outputs: { dispatch: { status: 'pr_created', ticketId: 'T-1', attempts: 1, pullRequest: 'https://github.com/o/r/pull/7' } } };
const BRANCH = { status: 'completed', outputs: { dispatch: { status: 'branch_pushed', ticketId: 'T-1', attempts: 3, branch: 'ai-factory/t-1' } } };
const HELD = { status: 'quarantined', reason: 'baseline check failed: $ npx tsc\nsrc/a.ts(1,1): error', fault: { code: 'BASELINE_RED' }, preserved: 'quarantine/t-1' };

describe('resultOf', () => {
  it('should name the pull request when one was opened', () => {
    expect(resultOf({ trail: [], results: [PR] })).toBe('pull request https://github.com/o/r/pull/7');
  });

  it('should name the pushed branch when there is no pull request provider', () => {
    expect(resultOf({ trail: [], results: [BRANCH] })).toBe('branch ai-factory/t-1 pushed (no pull request provider)');
  });

  it('should give the fault, the first line of the reason and the kept branch for a held run', () => {
    expect(resultOf({ trail: [], results: [HELD] })).toBe('held (BASELINE_RED): baseline check failed: $ npx tsc; kept on quarantine/t-1');
  });

  it('should say no changes were needed when the agent changed nothing', () => {
    expect(resultOf({ trail: [], results: [{ status: 'completed', outputs: { dispatch: { status: 'no_changes', ticketId: 'T-1' } } }] })).toBe('no changes were needed');
  });

  it('should join the lines of several runs in order', () => {
    expect(resultOf({ trail: [], results: [BRANCH, HELD] })).toBe('branch ai-factory/t-1 pushed (no pull request provider) | held (BASELINE_RED): baseline check failed: $ npx tsc; kept on quarantine/t-1');
  });

  it('should read a single run that is not wrapped in a dispatch outcome', () => {
    expect(resultOf(HELD)).toContain('held (BASELINE_RED)');
  });

  it('should name the pushed branch when a ticket ran without dispatch and returned its own outcome', () => {
    expect(resultOf({ status: 'branch_pushed', ticketId: 'CHK-1', attempts: 1, branch: 'ai-factory/chk-1' })).toBe('branch ai-factory/chk-1 pushed (no pull request provider)');
  });

  it('should name the pull request when a ticket ran without dispatch and returned its own outcome', () => {
    expect(resultOf({ status: 'pr_created', ticketId: 'CHK-1', attempts: 1, pullRequest: 'https://github.com/o/r/pull/9' })).toBe('pull request https://github.com/o/r/pull/9');
  });

  it('should say no changes were needed when a ticket ran without dispatch and changed nothing', () => {
    expect(resultOf({ status: 'no_changes', ticketId: 'CHK-1' })).toBe('no changes were needed');
  });

  it('should name the kept branch when a held ticket ran without dispatch', () => {
    expect(resultOf({ status: 'quarantined', ticketId: 'CHK-2', attempts: 3, branch: 'quarantine/chk-2', reason: 'verify failed', fault: { code: 'VERIFY_FAILED' } })).toBe('held (VERIFY_FAILED): verify failed; kept on quarantine/chk-2');
  });

  it.each([[undefined], [null], ['text'], [{ trail: [], results: [] }], [{ trail: [], results: [{ status: 'not_triggered' }] }], [{ trail: [], results: [{ status: 'completed', outputs: {} }] }]])('should give nothing for %j', (outcome) => {
    expect(resultOf(outcome)).toBeUndefined();
  });
});

describe('deliversChange', () => {
  it('should count a pull request line as a change when the line names one', () => {
    expect(deliversChange('pull request https://example.test/acme/widgets/pull/7')).toBe(true);
  });

  it('should count a pushed branch as a change when it sits inside a joined line', () => {
    expect(deliversChange('held (BASELINE_RED): red | branch ai-factory/t-1 pushed (no pull request provider)')).toBe(true);
  });

  it('should not count a change when the line says no changes or a hold', () => {
    expect(deliversChange('no changes were needed | held (BASELINE_RED): red; kept on quarantine/t-1')).toBe(false);
  });

  it('should not count a change when there is no result', () => {
    expect(deliversChange(undefined)).toBe(false);
  });
});

describe('isDeliveredJob', () => {
  it('should count a job as delivered when it is done with a pushed branch', () => {
    expect(isDeliveredJob({ state: 'done', result: 'branch ai-factory/t-1 pushed (no pull request provider)' })).toBe(true);
  });

  it('should not count a plan resume job as delivered, because the ticket row carries the same pull request', () => {
    expect(isDeliveredJob({ state: 'done', source: 'plan-resume', result: 'pull request https://git.example.test/org/repo/pull/1' })).toBe(false);
  });

  it('should not count a job as delivered when it is quarantined, even with a branch line', () => {
    expect(isDeliveredJob({ state: 'quarantined', result: 'branch ai-factory/t-1 pushed (no pull request provider)' })).toBe(false);
  });
});

describe('a plan waiting at its gate', () => {
  const AWAITING = { status: 'awaiting_review', ticketId: 'T-1', gateId: 'ticket-to-pr:T-1:abcd1234' };

  it('should name the gate a person must answer when the ticket waits for plan review', () => {
    expect(resultOf(AWAITING)).toBe('waiting for a person to review the plan at gate ticket-to-pr:T-1:abcd1234');
  });

  it('should finish the job as done when the ticket waits for plan review', () => {
    expect(finalStateOf(AWAITING)).toBe('done');
  });

  it('should mark the job as awaiting review and not delivered when its result names the plan gate', () => {
    const job = { state: 'done', result: 'waiting for a person to review the plan at gate ticket-to-pr:T-1:abcd1234' };

    expect([isAwaitingReviewJob(job), isDeliveredJob(job)]).toEqual([true, false]);
  });

  it('should post no comment on the ticket when the ticket waits for plan review', () => {
    expect(writeBackText(AWAITING)).toBeUndefined();
  });
});
