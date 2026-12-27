import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ImproveData } from '../cli/commands/improve';
import type { CommandResult } from '../cli/types';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import type { NotifyPort } from '../ports/notify';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { createImproveTick, openLedgerJobs, startImproveTimer, type WorkInProgress } from './timer';

const HOUR_MS = 3_600_000;
const IDLE: WorkInProgress = { queued: 0, ledgerOpen: 0, scanRunning: false };
const BUSY: WorkInProgress = { queued: 1, ledgerOpen: 1, scanRunning: false };
const idle = (): WorkInProgress => IDLE;

function report(overrides: { changes?: boolean; pullRequest?: string; alreadyProposed?: boolean; problems?: string[] } = {}): CommandResult<ImproveData> {
  const changes = overrides.changes ?? true;
  return {
    command: 'improve propose',
    exitCode: overrides.problems === undefined ? 0 : 1,
    problems: (overrides.problems ?? []).map((message) => ({ message, fix: 'npm run factory -- config check' })),
    data: {
      window: { from: '2026-11-15T12:00:00.000Z', to: '2026-12-15T12:00:00.000Z', days: 30 },
      dryRun: overrides.pullRequest === undefined,
      database: '/srv/acme/data/factory-memory.db',
      runsRead: 3,
      notes: [],
      ...(overrides.pullRequest === undefined ? {} : { pullRequest: overrides.pullRequest, alreadyProposed: overrides.alreadyProposed === true }),
      proposal: {
        repeated: [{ code: 'AGENT_TIMED_OUT', meaning: 'Run it again.', tickets: 3, runs: [] }],
        rare: [],
        changes: changes ? [{ field: 'agents.timeoutMs', label: 'agent time limit', plain: '15 minutes to 30 minutes', from: 900_000, to: 1_800_000, cause: 'AGENT_TIMED_OUT', why: 'Agents keep running out of time' }] : [],
        localAdvice: [],
        lessons: [],
        problems: [],
      },
    },
  };
}

function fakeNotify(): NotifyPort & { send: ReturnType<typeof vi.fn> } {
  return { id: 'fake', send: vi.fn(() => Promise.resolve({ provider: 'fake', delivered: true })) };
}

describe('createImproveTick', () => {
  it('should log a one-line summary and send one notice naming the commands when a change is proposed', async () => {
    const notify = fakeNotify();
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve(report()), notify, logger, workInProgress: idle });

    await tick();

    expect(info).toHaveBeenCalledWith({ runsRead: 3, repeated: ['AGENT_TIMED_OUT'], changes: ['agents.timeoutMs'] }, 'timed improvement report ran');
    expect(notify.send.mock.calls).toEqual([
      [
        {
          level: 'action_needed',
          channel: 'factory-improve',
          subject: 'Factory improvement proposed: agent time limit 15 minutes to 30 minutes',
          body: [
            'The improvement report for the last 30 days found a cause that repeated and a change for it:',
            '- agent time limit (agents.timeoutMs): 15 minutes to 30 minutes, because AGENT_TIMED_OUT repeated on 3 tickets.',
            '',
            'Read the report: npm run factory -- improve propose',
            'Open it as a pull request: npm run factory -- improve propose --open-pr',
          ].join('\n'),
          correlationId: expect.stringMatching(/^factory-improve:[0-9a-f]{12}$/) as unknown,
        },
      ],
    ]);
  });

  it('should not send the notice again when the same proposal comes on the next tick', async () => {
    const notify = fakeNotify();
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve(report()), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();
    await tick();

    expect(notify.send).toHaveBeenCalledTimes(1);
  });

  it('should announce the proposal again when it went away and came back', async () => {
    const notify = fakeNotify();
    const results = [report(), report({ changes: false }), report()];
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve(results.shift() ?? report()), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();
    await tick();
    await tick();

    expect(notify.send).toHaveBeenCalledTimes(2);
  });

  it('should pass openPr and name the pull request in the notice when the setting opens one', async () => {
    const notify = fakeNotify();
    const run = vi.fn((_openPr: boolean) => Promise.resolve(report({ pullRequest: 'https://example.test/acme/widgets/pull/7' })));
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run, notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(run.mock.calls.map((call) => call[0])).toEqual([true]);
    expect(notify.send).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('Opened pull request https://example.test/acme/widgets/pull/7 for review. It changes only the definition file and is never merged by the factory.') as unknown }));
  });

  it('should send no notice when the proposal is already waiting in an open pull request', async () => {
    const notify = fakeNotify();
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(report({ pullRequest: '42', alreadyProposed: true })), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send).not.toHaveBeenCalled();
  });

  it('should log the problems at warn and send nothing when the report has problems', async () => {
    const notify = fakeNotify();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(report({ problems: ['--open-pr needs a code host to open the pull request on; VCS_PROVIDER is none'] })), notify, logger, workInProgress: idle });

    await tick();

    expect(warn).toHaveBeenCalledWith(
      { runsRead: 3, repeated: ['AGENT_TIMED_OUT'], changes: ['agents.timeoutMs'], problems: ['--open-pr needs a code host to open the pull request on; VCS_PROVIDER is none'] },
      'timed improvement report found problems',
    );
    expect(notify.send).not.toHaveBeenCalled();
  });

  it('should skip a tick when the last run is still going', async () => {
    let finish: (value: CommandResult<ImproveData>) => void = () => undefined;
    const run = vi.fn(() => new Promise<CommandResult<ImproveData>>((resolve) => (finish = resolve)));
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run, notify: fakeNotify(), logger: makeMockLogger(), workInProgress: idle });

    const first = tick();
    await tick();
    finish(report({ changes: false }));
    await first;

    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe('createImproveTick queue-idle guard', () => {
  it('should open the pull request when no ticket or scan is queued or running', async () => {
    const run = vi.fn((_openPr: boolean) => Promise.resolve(report({ pullRequest: '42' })));
    const workInProgress = vi.fn(idle);
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run, notify: fakeNotify(), logger: makeMockLogger(), workInProgress });

    await tick();

    expect([workInProgress.mock.calls.length, run.mock.calls.map((call) => call[0])]).toEqual([1, [true]]);
  });

  it('should skip the tick with a log line and try again next tick when a ticket is queued or running', async () => {
    const run = vi.fn(() => Promise.resolve(report({ pullRequest: '42' })));
    const states = [BUSY, IDLE];
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run, notify: fakeNotify(), logger, workInProgress: () => states.shift() ?? IDLE });

    await tick();
    const runsAfterBusyTick = run.mock.calls.length;
    await tick();

    expect(info).toHaveBeenCalledWith({ queued: 1, ledgerOpen: 1, scanRunning: false }, 'timed improvement report skipped: tickets or a scan are queued or running; trying again next tick');
    expect([runsAfterBusyTick, run.mock.calls.length]).toEqual([0, 1]);
  });

  it('should skip the tick when a scan is running and nothing is queued', async () => {
    const run = vi.fn(() => Promise.resolve(report({ pullRequest: '42' })));
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run, notify: fakeNotify(), logger: makeMockLogger(), workInProgress: () => ({ queued: 0, ledgerOpen: 0, scanRunning: true }) });

    await tick();

    expect(run).not.toHaveBeenCalled();
  });

  it('should skip the tick and log at warn when the queue state cannot be read', async () => {
    const run = vi.fn(() => Promise.resolve(report({ pullRequest: '42' })));
    const notify = fakeNotify();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const workInProgress = (): WorkInProgress => {
      throw new Error('database is locked');
    };
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run, notify, logger, workInProgress });

    await tick();

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed improvement report skipped: could not read whether tickets are queued or running; trying again next tick');
    expect([run.mock.calls.length, notify.send.mock.calls.length]).toEqual([0, 0]);
  });

  it('should run as before without reading the queue when the open-PR setting is off', async () => {
    const run = vi.fn((_openPr: boolean) => Promise.resolve(report()));
    const notify = fakeNotify();
    const workInProgress = vi.fn(() => BUSY);
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run, notify, logger: makeMockLogger(), workInProgress });

    await tick();

    expect([workInProgress.mock.calls.length, run.mock.calls.map((call) => call[0]), notify.send.mock.calls.length]).toEqual([0, [false], 1]);
  });
});

describe('openLedgerJobs', () => {
  it('should count queued and running jobs and not finished ones when the ledger is on', () => {
    let ids = 0;
    const ledger = new SqliteJobLedger(':memory:', { newId: () => `job-${(ids += 1)}` });
    ledger.record('ACME-1', { source: 'webhook', summary: 'Fix the widget', payload: {} });
    ledger.record('ACME-2', { source: 'webhook', summary: 'Fix the gadget', payload: {} });
    ledger.record('ACME-3', { source: 'webhook', summary: 'Fix the sprocket', payload: {} });
    ledger.claim('job-2');
    ledger.claim('job-3');
    ledger.finish('job-3', 'done');

    const open = openLedgerJobs(ledger);
    ledger.close();

    expect(open).toBe(2);
  });

  it('should count nothing when the ledger is off', () => {
    expect(openLedgerJobs(undefined)).toBe(0);
  });

  it('should throw when the ledger cannot be read', () => {
    const ledger = new SqliteJobLedger(':memory:');
    ledger.close();

    expect(() => openLedgerJobs(ledger)).toThrow();
  });
});

describe('startImproveTimer', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should run the report once per interval and not at start when hours is above 0', async () => {
    vi.useFakeTimers();
    const run = vi.fn(() => Promise.resolve(report({ changes: false })));
    const timer = startImproveTimer({ hours: 6, openPr: false }, { run, notify: fakeNotify(), logger: makeMockLogger(), workInProgress: idle });

    const atStart = run.mock.calls.length;
    await vi.advanceTimersByTimeAsync(HOUR_MS * 12);

    expect([atStart, run.mock.calls.length]).toEqual([0, 2]);
    await timer.stop();
  });

  it('should start no timer when hours is 0', () => {
    vi.useFakeTimers();

    startImproveTimer({ hours: 0, openPr: false }, { run: vi.fn(), notify: fakeNotify(), logger: makeMockLogger(), workInProgress: idle });

    expect(vi.getTimerCount()).toBe(0);
  });

  it('should log a failed run at warn when the report throws', async () => {
    vi.useFakeTimers();
    const logger = makeMockLogger();
    const warn = vi.spyOn(logger, 'warn');
    const timer = startImproveTimer({ hours: 1, openPr: false }, { run: () => Promise.reject(new Error('database is locked')), notify: fakeNotify(), logger, workInProgress: idle });

    await vi.advanceTimersByTimeAsync(HOUR_MS);

    expect(warn).toHaveBeenCalledWith({ reason: 'database is locked' }, 'timed improvement report failed');
    await timer.stop();
  });

  it('should wait for a run in progress and run no more when it is stopped', async () => {
    vi.useFakeTimers();
    let finish: (value: CommandResult<ImproveData>) => void = () => undefined;
    const run = vi.fn(() => new Promise<CommandResult<ImproveData>>((resolve) => (finish = resolve)));
    const timer = startImproveTimer({ hours: 1, openPr: false }, { run, notify: fakeNotify(), logger: makeMockLogger(), workInProgress: idle });
    await vi.advanceTimersByTimeAsync(HOUR_MS);

    let stopped = false;
    const stopping = timer.stop().then(() => (stopped = true));
    await Promise.resolve();
    const beforeFinish = stopped;
    finish(report({ changes: false }));
    await stopping;
    await vi.advanceTimersByTimeAsync(HOUR_MS * 3);

    expect([beforeFinish, stopped, run.mock.calls.length, vi.getTimerCount()]).toEqual([false, true, 1, 0]);
  });
});

const SUGGESTIONS = {
  classification: {
    maxRuns: 5,
    unclassified: 4,
    sent: 3,
    left: 1,
    stoppedAtTimeLimit: false,
    groups: [{ code: 'AGENT_FAILED', meaning: 'Read the reason.', tickets: 2, runs: [{ jobId: 'job-1', ticket: 'acme-1', state: 'failed' as const, at: '2026-12-01T10:00:00.000Z' }, { jobId: 'job-2', ticket: 'acme-2', state: 'failed' as const, at: '2026-12-02T10:00:00.000Z' }] }],
  },
};

describe('createImproveTick model step', () => {
  it('should send the notice before the model step starts when the report defers the step', async () => {
    const order: string[] = [];
    const notify: NotifyPort = { id: 'fake', send: () => { order.push('notice'); return Promise.resolve({ provider: 'fake', delivered: true }); } };
    const modelStep = () => { order.push('model step'); return Promise.resolve({}); };
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...report(), modelStep }), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(order).toEqual(['notice', 'model step']);
  });

  it('should log one line of counts per fault code when the model step makes suggestions', async () => {
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...report(), modelStep: () => Promise.resolve(SUGGESTIONS) }), notify: fakeNotify(), logger, workInProgress: idle });

    await tick();

    expect(info).toHaveBeenCalledWith({ sent: 3, unclassified: 4, left: 1, suggested: { AGENT_FAILED: { runs: 2, tickets: 2 } } }, 'timed improvement report model suggestions');
  });

  it('should log nothing extra when the model step makes no suggestion', async () => {
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...report(), modelStep: () => Promise.resolve({ classification: { ...SUGGESTIONS.classification, groups: [] } }) }), notify: fakeNotify(), logger, workInProgress: idle });

    await tick();

    expect(info.mock.calls.map((call) => call[1])).toEqual(['timed improvement report ran']);
  });

  it('should log the reason when the model step was skipped', async () => {
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const note = 'the model step (IMPROVE_CLASSIFY_MAX_RUNS) was skipped because the spending limit (COST_LIMIT) is reached for this period';
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...report(), modelStep: () => Promise.resolve({ note }) }), notify: fakeNotify(), logger, workInProgress: idle });

    await tick();

    expect(info).toHaveBeenCalledWith({ note }, 'timed improvement report model step skipped');
  });
});


describe('createImproveTick re-check after a model step that runs first (ADR 0135, Amendment 4)', () => {
  const runThatAsks = (stillIdle: () => boolean) => Promise.resolve(stillIdle() ? report({ pullRequest: '42' }) : { ...report(), skipped: 'busy' as const, modelStep: () => Promise.resolve(SUGGESTIONS) });

  it('should read the queue again and skip with the log line when tickets started during the model step', async () => {
    const states = [IDLE, BUSY];
    const workInProgress = vi.fn(() => states.shift() ?? IDLE);
    const notify = fakeNotify();
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: (_openPr, stillIdle) => runThatAsks(stillIdle), notify, logger, workInProgress });

    await tick();

    expect({ reads: workInProgress.mock.calls.length, notices: notify.send.mock.calls.length, logged: info.mock.calls.map((call) => call[1]) }).toEqual({
      reads: 2,
      notices: 0,
      logged: ['timed improvement report skipped: tickets or a scan are queued or running; trying again next tick', 'timed improvement report model suggestions'],
    });
  });

  it('should open the pull request and send the notice when the queue is still idle after the model step', async () => {
    const workInProgress = vi.fn(idle);
    const notify = fakeNotify();
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: (_openPr, stillIdle) => runThatAsks(stillIdle), notify, logger: makeMockLogger(), workInProgress });

    await tick();

    expect({ reads: workInProgress.mock.calls.length, notices: notify.send.mock.calls.length }).toEqual({ reads: 2, notices: 1 });
  });

  it('should say the runs were labelled by the model in the notice when some of the evidence came from it', async () => {
    const notify = fakeNotify();
    const base = report();
    const group = { code: 'AGENT_TIMED_OUT', meaning: 'Run it again.', tickets: 3, runs: [{ jobId: 'job-1', ticket: 'acme-1', state: 'quarantined' as const, at: '2026-12-01T10:00:00.000Z' }, { jobId: 'job-2', ticket: 'acme-2', state: 'failed' as const, at: '2026-12-02T10:00:00.000Z', labelledBy: 'model' as const }] };
    const result = { ...base, data: { ...base.data, proposal: { ...base.data.proposal, repeated: [group] } } };
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve(result), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining('- agent time limit (agents.timeoutMs): 15 minutes to 30 minutes, because AGENT_TIMED_OUT repeated on 3 tickets (1 of the runs labelled by the model, not by the fixed rules).') as unknown }));
  });
});

describe('startImproveTimer shutdown during a model step that runs first', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should open no pull request and not read the queue again when the gateway stops during the model step', async () => {
    vi.useFakeTimers();
    let finishStep: () => void = () => undefined;
    const answers: boolean[] = [];
    const run = (_openPr: boolean, stillIdle: () => boolean) => new Promise<void>((resolve) => (finishStep = resolve)).then(() => {
      answers.push(stillIdle());
      return { ...report(), skipped: 'busy' as const };
    });
    const workInProgress = vi.fn(idle);
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const timer = startImproveTimer({ hours: 1, openPr: true }, { run, notify: fakeNotify(), logger, workInProgress });
    await vi.advanceTimersByTimeAsync(HOUR_MS);

    const stopping = timer.stop();
    finishStep();
    await stopping;

    expect({ answers, reads: workInProgress.mock.calls.length, logged: info.mock.calls.map((call) => call[0]) }).toEqual({ answers: [false], reads: 1, logged: ['timed improvement report skipped before the pull request: the gateway is shutting down'] });
  });
});

describe('createImproveTick persona pull request (ADR 0147, step 4)', () => {
  const withPersona = (alreadyProposed: boolean): CommandResult<ImproveData> => {
    const base = report({ changes: false });
    return { ...base, data: { ...base.data, personaPullRequest: { lessonId: 'review-rejected-1', pullRequest: 'https://example.test/acme/widgets/pull/9', alreadyProposed } } };
  };

  it('should send one notice naming the lesson and the pull request when a persona pull request opens', async () => {
    const notify = fakeNotify();
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(withPersona(false)), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send.mock.calls).toEqual([
      [
        {
          level: 'action_needed',
          channel: 'factory-improve',
          subject: "Factory improvement proposed: lesson review-rejected-1 for an agent's instructions",
          body: 'The improvement report opened pull request https://example.test/acme/widgets/pull/9 for review. It adds one fixed, approved lesson line (review-rejected-1) to one persona file and is never merged by the factory.\nRead the report: npm run factory -- improve propose',
          correlationId: 'factory-improve:persona:review-rejected-1',
        },
      ],
    ]);
  });

  it('should send nothing when the persona pull request was already waiting', async () => {
    const notify = fakeNotify();
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(withPersona(true)), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send.mock.calls).toEqual([]);
  });
});

describe('createImproveTick persona notices that fail', () => {
  const opened = (problems?: string[]): CommandResult<ImproveData> => {
    const base = report({ changes: false, ...(problems === undefined ? {} : { problems }) });
    return { ...base, data: { ...base.data, personaPullRequest: { lessonId: 'review-rejected-1', pullRequest: 'https://example.test/acme/widgets/pull/9', alreadyProposed: false } } };
  };
  const waiting = (): CommandResult<ImproveData> => {
    const base = report({ changes: false });
    return { ...base, data: { ...base.data, personaPullRequest: { lessonId: 'review-rejected-1', pullRequest: 'https://example.test/acme/widgets/pull/9', alreadyProposed: true } } };
  };

  it('should keep a notice that failed and send it at the next tick, once, when the pull request is already waiting by then', async () => {
    const notify = fakeNotify();
    notify.send.mockRejectedValueOnce(new Error('disk full'));
    const runs = [opened(), waiting(), waiting()];
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(runs.shift() ?? waiting()), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();
    await tick();
    await tick();

    expect(notify.send.mock.calls.map((call) => (call[0] as { subject: string }).subject)).toEqual([
      "Factory improvement proposed: lesson review-rejected-1 for an agent's instructions",
      "Factory improvement proposed: lesson review-rejected-1 for an agent's instructions",
    ]);
  });

  it('should keep a notice the adapter did not deliver', async () => {
    const notify = fakeNotify();
    notify.send.mockResolvedValueOnce({ provider: 'fake', delivered: false });
    const runs = [opened(), waiting()];
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(runs.shift() ?? waiting()), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();
    await tick();

    expect(notify.send.mock.calls.length).toBe(2);
  });

  it('should announce a persona pull request that opened when the other path found a problem', async () => {
    const notify = fakeNotify();
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(opened(['could not open the pull request: push refused'])), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send.mock.calls.length).toBe(1);
  });

  it('should announce a definition pull request that opened when the persona path found a problem', async () => {
    const notify = fakeNotify();
    const base = report({ pullRequest: 'https://example.test/acme/widgets/pull/7', problems: ['could not open the persona pull request: refused'] });
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(base), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send.mock.calls.map((call) => (call[0] as { subject: string }).subject)).toEqual(['Factory improvement proposed: agent time limit 15 minutes to 30 minutes']);
  });
});

describe('createImproveTick workflow pull request (ADR 0147, step 5)', () => {
  it('should send one notice naming the rule and the pull request when a workflow pull request opens', async () => {
    const notify = fakeNotify();
    const base = report({ changes: false });
    const opened = { ...base, data: { ...base.data, workflowPullRequest: { rule: 'W2', pullRequest: 'https://example.test/acme/widgets/pull/11', alreadyProposed: false } } };
    const { tick } = createImproveTick({ hours: 24, openPr: true }, { run: () => Promise.resolve(opened), notify, logger: makeMockLogger(), workInProgress: idle });

    await tick();

    expect(notify.send.mock.calls.map((call) => (call[0] as { subject: string; correlationId: string })).map(({ subject, correlationId }) => ({ subject, correlationId }))).toEqual([{ subject: 'Factory improvement proposed: workflow rule W2 in factory.json', correlationId: 'factory-improve:workflow:W2' }]);
  });
});

describe('createImproveTick workflow summary (review of #163)', () => {
  it('should name the workflow dry run in its summary and warn about a worktree left behind', async () => {
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const warn = vi.spyOn(logger, 'warn');
    const base = report({ changes: false });
    const proposal = { rule: 'W2' as const, code: 'GATE_EXPIRED', meaning: 'm', field: 'workflows.ticketToPr.plan.gate.expiryHours', status: 'would-propose' as const, detail: 'd' };
    const data = { ...base.data, workflowProposals: [proposal], cleanupWarnings: ['the pull request opened, but its temporary worktree /tmp/x could not be removed (locked); remove it by hand'] };
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...base, data }), notify: fakeNotify(), logger, workInProgress: idle });

    await tick();

    expect({ summary: info.mock.calls.find((call) => call[1] === 'timed improvement report ran')?.[0], warned: warn.mock.calls.some((call) => call[1] === 'timed improvement report: a pull request opened but its worktree was left behind') }).toEqual({ summary: { runsRead: 3, repeated: ['AGENT_TIMED_OUT'], changes: [], workflowChanges: ['W2 would-propose'] }, warned: true });
  });
});

describe('createImproveTick persona summary (review of #168)', () => {
  it('should name each persona disposition and say which branch is waiting to be checked', async () => {
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const base = report({ changes: false });
    const lesson = { persona: 'coder', code: 'REVIEW_REJECTED', meaning: 'm', line: 'l', approved: true, detail: 'd' };
    const personaProposals = [
      { ...lesson, lessonId: 'review-rejected-1', status: 'declined' as const, branches: ['factory-improve/persona-coder/review-rejected-1'] },
      { ...lesson, lessonId: 'no-progress-1', persona: 'fixer', status: 'would-propose' as const },
    ];
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...base, data: { ...base.data, personaProposals } }), notify: fakeNotify(), logger, workInProgress: idle });

    await tick();

    expect(info.mock.calls.find((call) => call[1] === 'timed improvement report ran')?.[0]).toEqual({
      runsRead: 3,
      repeated: ['AGENT_TIMED_OUT'],
      changes: [],
      personaChanges: ['review-rejected-1 declined', 'no-progress-1 would-propose'],
      personaBranchesToCheck: ['branch factory-improve/persona-coder/review-rejected-1 is waiting to be checked: it holds back lesson review-rejected-1, and it has no open pull request (a person closed it, or opening the pull request failed after the push). Delete it to allow the lesson again, or keep it to keep the lesson out'],
    });
  });
});

describe('createImproveTick persona summary for proposal branches on the remote (review of #169)', () => {
  const lesson = { persona: 'coder', code: 'REVIEW_REJECTED', meaning: 'm', line: 'l', approved: true, detail: 'd', status: 'on-remote' as const };
  const summaryOf = async (personaProposals: NonNullable<ImproveData['personaProposals']>) => {
    const logger = makeMockLogger();
    const info = vi.spyOn(logger, 'info');
    const base = report({ changes: false });
    const { tick } = createImproveTick({ hours: 24, openPr: false }, { run: () => Promise.resolve({ ...base, data: { ...base.data, personaProposals } }), notify: fakeNotify(), logger, workInProgress: idle });
    await tick();
    return info.mock.calls.find((call) => call[1] === 'timed improvement report ran')?.[0] as { personaBranchesToCheck?: string[] } | undefined;
  };

  it('should name another lesson\'s branch once, make no claim about its pull request and give no delete advice', async () => {
    const summary = await summaryOf([
      { ...lesson, lessonId: 'review-rejected-1', branches: ['factory-improve/persona-coder/no-progress-1'] },
      { ...lesson, lessonId: 'verify-failing-1', code: 'VERIFY_FAILING', branches: ['factory-improve/persona-coder/no-progress-1'] },
    ]);

    expect(summary).toMatchObject({
      personaChanges: ['review-rejected-1 on-remote', 'verify-failing-1 on-remote'],
      personaBranchesToCheck: ['branch factory-improve/persona-coder/no-progress-1, another proposal for the coder persona, is on the remote; lessons review-rejected-1 and verify-failing-1 wait until it is merged, closed or deleted'],
    });
  });

  it('should call a lesson\'s own unchecked branch its own, next to another lesson\'s branch', async () => {
    const summary = await summaryOf([
      { ...lesson, lessonId: 'verify-failing-1', code: 'VERIFY_FAILING', branches: ['factory-improve/persona-coder/verify-failing-1'] },
      { ...lesson, lessonId: 'review-rejected-1', branches: ['factory-improve/persona-coder/no-progress-1'] },
    ]);

    expect(summary?.personaBranchesToCheck).toEqual([
      'branch factory-improve/persona-coder/verify-failing-1, the proposal branch of lesson verify-failing-1, is on the remote, and the factory could not check whether it has an open pull request; lesson verify-failing-1 waits until it is merged, closed or deleted',
      'branch factory-improve/persona-coder/no-progress-1, another proposal for the coder persona, is on the remote; lesson review-rejected-1 waits until it is merged, closed or deleted',
    ]);
  });

  it('should give each lesson its own relation when one unchecked branch is the own branch of one and another proposal for the other', async () => {
    const branches = ['factory-improve/persona-coder/verify-failing-1'];
    const summary = await summaryOf([
      { ...lesson, lessonId: 'review-rejected-1', branches },
      { ...lesson, lessonId: 'verify-failing-1', code: 'VERIFY_FAILING', branches },
    ]);

    expect(summary?.personaBranchesToCheck).toEqual([
      'branch factory-improve/persona-coder/verify-failing-1, the proposal branch of lesson verify-failing-1, is on the remote, and the factory could not check whether it has an open pull request; for lesson review-rejected-1 it is another proposal for the coder persona; lessons verify-failing-1 and review-rejected-1 wait until it is merged, closed or deleted',
    ]);
    expect(summary?.personaBranchesToCheck?.join(' ')).not.toMatch(/[Dd]elete it|no open pull request/);
  });
});
