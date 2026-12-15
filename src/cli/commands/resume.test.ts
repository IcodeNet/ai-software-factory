import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../../lib/run-command';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { formatText } from '../format';
import { UsageError } from '../types';
import { createScriptResumeRunner, resumeCommand, type ResumeRunner } from './resume';

const TICKET = { id: 'PROJ-7', title: 'Add greet', description: 'd', acceptanceCriteria: 'a' };
const SECRET = 'test-secret-0123456789';
const PR = { status: 'pr_created' as const, ticketId: 'PROJ-7', attempts: 1, pullRequest: 'https://git.example.test/org/repo/pull/9' };

function contextWithTicket(ticket: unknown = TICKET) {
  const context = makeMockCliContext({ env: { WEBHOOK_SECRET: SECRET } });
  fs.writeFileSync(path.join(context.cwd, 'ticket.json'), typeof ticket === 'string' ? ticket : JSON.stringify(ticket));
  return context;
}

describe('resumeCommand', () => {
  it('should resume from the quarantine branch of the ticket when --from is not given', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, run);

    expect(run.mock.calls[0]?.[1]).toBe('quarantine/proj-7');
  });

  it('should resume from the branch given by --from when it is safe', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    await resumeCommand(contextWithTicket(), { ticket: 'ticket.json', from: 'quarantine/proj-7-fixed' }, run);

    expect(run.mock.calls[0]?.[1]).toBe('quarantine/proj-7-fixed');
  });

  it('should hand the ticket id to the script as the job key when --job is not given', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, run);

    expect(run.mock.calls[0]?.[2]).toMatchObject({ RESUME_JOB_KEY: 'PROJ-7' });
  });

  it('should hand the job key given by --job to the script when it is safe', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json', job: 'tracker:PROJ-7' }, run);

    expect([run.mock.calls[0]?.[2]?.RESUME_JOB_KEY, result.data.jobKey]).toEqual(['tracker:PROJ-7', 'tracker:PROJ-7']);
  });

  it('should throw a usage error and never run when --job is not a safe job key', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    await expect(resumeCommand(contextWithTicket(), { ticket: 'ticket.json', job: '--force' }, run)).rejects.toThrow(UsageError);
    expect(run).not.toHaveBeenCalled();
  });

  it('should resume without a job key and say the run is not recorded when the ticket id cannot be a job key and --job is absent', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    const result = await resumeCommand(contextWithTicket({ ...TICKET, id: 'PROJ 7' }), { ticket: 'ticket.json', from: 'quarantine/proj-7' }, run);

    expect(run.mock.calls[0]?.[2]).toHaveProperty('RESUME_JOB_KEY', undefined);
    expect([result.exitCode, result.data.jobKey, result.notes?.[0]?.message]).toEqual([
      0,
      undefined,
      'this resume will not be recorded in the job ledger, because the ticket id has characters a job key cannot hold (only letters, digits and ._:/- are allowed). Its "Waiting on you" item stays listed.',
    ]);
  });

  it('should clear a RESUME_JOB_KEY exported in the shell when the ticket id cannot be a job key', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: SECRET, RESUME_JOB_KEY: 'OTHER-1' } });
    fs.writeFileSync(path.join(context.cwd, 'ticket.json'), JSON.stringify({ ...TICKET, id: 'PROJ 7' }));

    await resumeCommand(context, { ticket: 'ticket.json', from: 'quarantine/proj-7' }, run);

    expect(run.mock.calls[0]?.[2]).toHaveProperty('RESUME_JOB_KEY', undefined);
  });

  it('should add no note when the ticket id is used as the job key', async () => {
    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, async () => PR);

    expect(result.notes).toEqual([]);
  });

  it('should exit 0 and report the pull request when the resumed ticket opens one', async () => {
    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, async () => PR);

    expect(result).toMatchObject({ exitCode: 0, problems: [], data: { ticketId: 'PROJ-7', fromBranch: 'quarantine/proj-7' } });
  });

  it('should exit 1 with the reason, the fault code and the fault advice when the resumed ticket is quarantined again', async () => {
    const fault = { code: 'VERIFY_FAILING', retry: 'after_human' as const, severity: 'warning' as const, action: 'A person fixes the quarantine branch, then resumes the ticket.' };
    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, async () => ({ status: 'quarantined', ticketId: 'PROJ-7', attempts: 3, branch: 'quarantine/proj-7', reason: 'verification still failing after 3 attempt(s)', fault }));

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]).toEqual({ message: 'resumed ticket ended as quarantined: verification still failing after 3 attempt(s) [VERIFY_FAILING]', fix: 'A person fixes the quarantine branch, then resumes the ticket.' });
  });

  it('should exit 1 with a git hint when the runner cannot start', async () => {
    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, async () => {
      throw new Error('branch quarantine/proj-7 is not on the remote');
    });

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]).toEqual({ message: 'resume could not start: branch quarantine/proj-7 is not on the remote', fix: 'git ls-remote --heads origin quarantine/proj-7   # the branch must be on the remote' });
  });

  it('should point at REPO_PATH and not at the remote branch when the repository folder does not exist', async () => {
    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, async () => {
      throw new Error('the folder /x/gone does not exist, so git could not start there');
    });

    expect(result.problems[0]?.fix).toBe('npm run factory -- config set REPO_PATH=/full/path/to/your/clone   # the folder must already hold a clone of the repository; to have the factory clone it instead, set REPO_URL to the repository address');
  });

  it('should exit 1 with the config problems and never run when the settings are invalid', async () => {
    const run = vi.fn<ResumeRunner>(async () => PR);
    const context = makeMockCliContext({ env: {} });
    fs.writeFileSync(path.join(context.cwd, 'ticket.json'), JSON.stringify(TICKET));

    const result = await resumeCommand(context, { ticket: 'ticket.json' }, run);

    expect(result.exitCode).toBe(1);
    expect(run).not.toHaveBeenCalled();
  });

  it('should throw a usage error when --ticket is missing', async () => {
    await expect(resumeCommand(makeMockCliContext(), {}, async () => PR)).rejects.toThrow(UsageError);
  });

  it('should throw a usage error when the ticket file does not exist', async () => {
    await expect(resumeCommand(makeMockCliContext(), { ticket: 'nope.json' }, async () => PR)).rejects.toThrow('cannot read the ticket file');
  });

  it('should throw a usage error when the ticket file is not JSON', async () => {
    await expect(resumeCommand(contextWithTicket('not json'), { ticket: 'ticket.json' }, async () => PR)).rejects.toThrow('is not valid JSON');
  });

  it('should throw a usage error naming the field when the ticket has no title', async () => {
    await expect(resumeCommand(contextWithTicket({ ...TICKET, title: '' }), { ticket: 'ticket.json' }, async () => PR)).rejects.toThrow('title');
  });

  it('should throw a usage error when the ticket file has an extra field', async () => {
    await expect(resumeCommand(contextWithTicket({ ...TICKET, extra: 'x' }), { ticket: 'ticket.json' }, async () => PR)).rejects.toThrow('ticket file problem');
  });

  it.each(['--upload-pack=evil', 'a/../b', 'bad name', 'a;b', '$(x)'])('should throw a usage error and never run when the branch name is %s', async (from) => {
    const run = vi.fn<ResumeRunner>(async () => PR);

    await expect(resumeCommand(contextWithTicket(), { ticket: 'ticket.json', from }, run)).rejects.toThrow('not a safe branch name');
    expect(run).not.toHaveBeenCalled();
  });

  it('should print the outcome and the pull request when the result is formatted', async () => {
    const result = await resumeCommand(contextWithTicket(), { ticket: 'ticket.json' }, async () => PR);

    expect(formatText(result)).toBe('resume PROJ-7 from quarantine/proj-7\noutcome: pr_created https://git.example.test/org/repo/pull/9');
  });
});

describe('createScriptResumeRunner', () => {
  it('should run the script with the ticket file and branch in its environment and parse the last stdout line', async () => {
    const runner = vi.fn<CommandRunner>(async () => ({ exitCode: 0, stdout: `log line\n${JSON.stringify(PR)}\n`, stderr: '' }));

    const outcome = await createScriptResumeRunner(runner, '/pkg')('/t/ticket.json', 'quarantine/proj-7', { PATH: '/bin' });

    expect(outcome).toEqual(PR);
    expect(runner).toHaveBeenCalledWith('/pkg/node_modules/.bin/tsx', ['scripts/resume-ticket.ts'], expect.objectContaining({ cwd: '/pkg', env: { PATH: '/bin', RESUME_TICKET_FILE: '/t/ticket.json', RESUME_FROM_BRANCH: 'quarantine/proj-7' } }));
  });

  it('should throw the last stderr line when the script fails', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: '', stderr: 'noise\nresume failed: branch x is not on the remote\n' });

    await expect(createScriptResumeRunner(runner, '/pkg')('/t/t.json', 'x', {})).rejects.toThrow('resume failed: branch x is not on the remote');
  });

  it('should throw when the last stdout line is not an outcome', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 0, stdout: 'garbage\n', stderr: '' });

    await expect(createScriptResumeRunner(runner, '/pkg')('/t/t.json', 'x', {})).rejects.toThrow();
  });
});
