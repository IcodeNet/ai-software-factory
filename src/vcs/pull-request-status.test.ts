import { describe, expect, it, vi } from 'vitest';
import failing from './__fixtures__/pr-view-failing.json';
import passing from './__fixtures__/pr-view-checks.json';
import { createPullRequestStatusReader, PULL_REQUEST_REF, resultOfCheck, reviewStateOf, statusFromView } from './pull-request-status';

const SETTINGS = { provider: 'github' as const, baseBranch: 'main', timeoutMs: 1000 };

describe('statusFromView', () => {
  it('should report a merged pull request as merged with nothing to do', () => {
    const status = statusFromView(passing);

    expect(status).toMatchObject({ state: 'merged', review: 'approved', summary: 'The pull request is merged.' });
    expect(status.checks).toHaveLength(18);
  });

  it('should name the failed checks and the missing review when an open pull request has failures', () => {
    const status = statusFromView(failing);

    expect(status.state).toBe('open');
    expect(status.review).toBe('review_required');
    expect(status.checks.filter((check) => check.result === 'failed')).toHaveLength(3);
    expect(status.summary).toMatch(/^3 check\(s\) failed: .+; a review is still needed\.$/);
  });

  it('should say all is well when an open pull request has only passing checks and no review rule', () => {
    const status = statusFromView({ state: 'OPEN', reviewDecision: '', statusCheckRollup: [{ name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }] });

    expect(status.summary).toBe('All checks passed and nothing is waiting.');
  });

  it('should count a running check as pending', () => {
    const status = statusFromView({ state: 'OPEN', reviewDecision: null, statusCheckRollup: [{ name: 'build', status: 'IN_PROGRESS', conclusion: '' }] });

    expect(status.summary).toBe('1 check(s) still running.');
  });

  it('should report a requested change', () => {
    const status = statusFromView({ state: 'OPEN', reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [] });

    expect(status.summary).toBe('a reviewer asked for changes.');
  });

  it('should read a commit status the same way as a check run', () => {
    expect(resultOfCheck({ name: 'ci', state: 'FAILURE' })).toBe('failed');
    expect(resultOfCheck({ name: 'ci', state: 'SUCCESS' })).toBe('passed');
    expect(resultOfCheck({ name: 'ci', state: 'PENDING' })).toBe('pending');
  });

  it('should throw when the JSON has no state', () => {
    expect(() => statusFromView({ statusCheckRollup: [] })).toThrow();
  });

  it('should map every review decision', () => {
    expect([reviewStateOf('APPROVED'), reviewStateOf('CHANGES_REQUESTED'), reviewStateOf('REVIEW_REQUIRED'), reviewStateOf(''), reviewStateOf(undefined)]).toEqual(['approved', 'changes_requested', 'review_required', 'none', 'none']);
  });
});

describe('PULL_REQUEST_REF', () => {
  it('should accept a number and a pull request link', () => {
    expect(PULL_REQUEST_REF.test('42')).toBe(true);
    expect(PULL_REQUEST_REF.test('https://github.com/acme/widgets/pull/42')).toBe(true);
  });

  it('should refuse an option, a path and a link to something else', () => {
    expect(PULL_REQUEST_REF.test('--web')).toBe(false);
    expect(PULL_REQUEST_REF.test('../x')).toBe(false);
    expect(PULL_REQUEST_REF.test('https://github.com/acme/widgets/issues/42')).toBe(false);
  });
});

describe('createPullRequestStatusReader', () => {
  it('should call gh pr view with fixed arguments and parse its JSON', async () => {
    const runner = vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify(failing), stderr: '' }));

    const status = await createPullRequestStatusReader(SETTINGS, runner, { PATH: '/usr/bin', HOME: '/h' })('42');

    expect(runner).toHaveBeenCalledWith('gh', ['pr', 'view', '42', '--json', 'state,reviewDecision,statusCheckRollup'], expect.objectContaining({ timeoutMs: 1000, cwd: expect.any(String) }));
    expect(status.state).toBe('open');
  });

  it('should refuse an unsafe reference before running anything', async () => {
    const runner = vi.fn();

    await expect(createPullRequestStatusReader(SETTINGS, runner)('--web')).rejects.toThrow(/must be a number/);
    expect(runner).not.toHaveBeenCalled();
  });

  it('should say Azure Repos is not supported yet', async () => {
    const runner = vi.fn();

    await expect(createPullRequestStatusReader({ ...SETTINGS, provider: 'azure_devops' }, runner)('42')).rejects.toThrow(/only supported for VCS_PROVIDER=github/);
  });
});
