import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../../lib/run-command';
import failing from '../../vcs/__fixtures__/pr-view-failing.json';
import passing from '../../vcs/__fixtures__/pr-view-checks.json';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { formatText } from '../format';
import { UsageError } from '../types';
import { prFixCommand, prStatusCommand } from './pr';
import type { ResumeRunner } from './resume';

const TICKET = { id: 'PROJ-7', title: 'Add greet', description: 'd', acceptanceCriteria: 'a' };
const ENV = { WEBHOOK_SECRET: 'test-secret-not-real-0123456789', VCS_PROVIDER: 'github' };
const DONE = { status: 'pr_created' as const, ticketId: 'PROJ-7', attempts: 1, pullRequest: '42' };

function readerReturning(json: unknown): CommandRunner {
  return vi.fn(async () => ({ exitCode: 0, stdout: JSON.stringify(json), stderr: '' }));
}

function context(env: Record<string, string> = ENV) {
  const ctx = makeMockCliContext({ env });
  fs.writeFileSync(path.join(ctx.cwd, 'ticket.json'), JSON.stringify(TICKET));
  return ctx;
}

describe('prStatusCommand', () => {
  it('should print the checks and the summary when the pull request can be read', async () => {
    const result = await prStatusCommand(context(), { pr: '42' }, readerReturning(failing));

    expect(result.exitCode).toBe(0);
    expect(formatText(result)).toContain('3 check(s) failed');
  });

  it('should refuse an unsafe pull request reference as a usage error', async () => {
    await expect(prStatusCommand(context(), { pr: '--web' }, readerReturning(failing))).rejects.toBeInstanceOf(UsageError);
  });

  it('should need --pr', async () => {
    await expect(prStatusCommand(context(), {}, readerReturning(failing))).rejects.toBeInstanceOf(UsageError);
  });

  it('should say VCS_PROVIDER must be github when it is not', async () => {
    const result = await prStatusCommand(context({ WEBHOOK_SECRET: ENV.WEBHOOK_SECRET, VCS_PROVIDER: 'none' }), { pr: '42' }, readerReturning(failing));

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.fix).toBe('npm run factory -- config set VCS_PROVIDER=github');
  });

  it('should give a gh sign-in fix when gh fails', async () => {
    const broken: CommandRunner = async () => ({ exitCode: 1, stdout: '', stderr: 'not logged in' });

    const result = await prStatusCommand(context(), { pr: '42' }, broken);

    expect(result.problems[0]?.fix).toContain('gh auth status');
  });
});

describe('prFixCommand', () => {
  it('should run no agent when the pull request has nothing wrong', async () => {
    const resume = vi.fn<ResumeRunner>(async () => DONE);

    const result = await prFixCommand(context(), { pr: '42', ticket: 'ticket.json' }, readerReturning(passing), resume);

    expect(result.data.nothingToFix).toBe(true);
    expect(resume).not.toHaveBeenCalled();
  });

  it('should run one repair on the ticket branch, with the summary as feedback, when a check failed', async () => {
    const resume = vi.fn<ResumeRunner>(async () => DONE);

    const result = await prFixCommand(context(), { pr: '42', ticket: 'ticket.json' }, readerReturning(failing), resume);

    expect(result.exitCode).toBe(0);
    expect(resume.mock.calls[0]?.[1]).toBe('ai-factory/proj-7');
    expect(resume.mock.calls[0]?.[2]).toMatchObject({ RESUME_PULL_REQUEST: '42', RESUME_FEEDBACK: expect.stringContaining('3 check(s) failed') });
  });

  it('should clear RESUME_JOB_KEY for the repair when the shell exports one', async () => {
    const resume = vi.fn<ResumeRunner>(async () => DONE);

    await prFixCommand(context({ ...ENV, RESUME_JOB_KEY: 'PROJ-7' }), { pr: '42', ticket: 'ticket.json' }, readerReturning(failing), resume);

    expect(resume.mock.calls[0]?.[2]).toHaveProperty('RESUME_JOB_KEY', undefined);
  });

  it('should run a repair when a reviewer asked for changes', async () => {
    const resume = vi.fn<ResumeRunner>(async () => DONE);
    const asked = { state: 'OPEN', reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [] };

    await prFixCommand(context(), { pr: '42', ticket: 'ticket.json' }, readerReturning(asked), resume);

    expect(resume).toHaveBeenCalledTimes(1);
  });

  it('should run no agent when the pull request is already merged', async () => {
    const resume = vi.fn<ResumeRunner>(async () => DONE);
    const merged = { state: 'MERGED', reviewDecision: 'CHANGES_REQUESTED', statusCheckRollup: [{ name: 'x', status: 'COMPLETED', conclusion: 'FAILURE' }] };

    await prFixCommand(context(), { pr: '42', ticket: 'ticket.json' }, readerReturning(merged), resume);

    expect(resume).not.toHaveBeenCalled();
  });

  it('should report a failed repair with exit 1', async () => {
    const resume = vi.fn<ResumeRunner>(async () => ({ status: 'quarantined' as const, ticketId: 'PROJ-7', attempts: 3, branch: 'quarantine/proj-7', reason: 'verification still failing', fault: { code: 'VERIFY_FAILING', retry: 'after_human', severity: 'warning', action: 'x' } }));

    const result = await prFixCommand(context(), { pr: '42', ticket: 'ticket.json' }, readerReturning(failing), resume);

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.message).toContain('quarantined');
  });

  it('should need --ticket', async () => {
    await expect(prFixCommand(context(), { pr: '42' }, readerReturning(failing))).rejects.toBeInstanceOf(UsageError);
  });
});
