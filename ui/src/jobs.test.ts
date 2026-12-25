import { describe, expect, it } from 'vitest';
import { ageText, deliveredLine, isDelivered, jobsFromResponse, jobStateLabel, lastOutputText, nextStep, pausedLine, queueBadge, latestReview, reviewLine, settledTrail, trailOf, tryText, visibleJobs, type JobSummary } from './jobs';

const JOB = { id: 'job-1', key: 'PROJ-1', source: 'jira-or-ado', summary: 'Add greet', state: 'failed', attempts: 1, recoveries: 0, createdAt: '2026-10-22T09:00:00.000Z', updatedAt: '2026-10-22T09:00:05.000Z', lastError: 'verify failed' };

describe('jobsFromResponse', () => {
  it('should read the counts and jobs when the answer has the right shape', () => {
    expect(jobsFromResponse({ enabled: true, counts: { queued: 2, failed: 1 }, jobs: [JOB] })).toEqual({ enabled: true, counts: { queued: 2, failed: 1 }, jobs: [JOB] });
  });

  it.each([[null], [undefined], ['text'], [42], [[]]])('should give an empty disabled view for the bad answer %j', (body) => {
    expect(jobsFromResponse(body)).toEqual({ enabled: false, counts: {}, jobs: [] });
  });

  it('should drop a job whose state is not one the ledger uses', () => {
    expect(jobsFromResponse({ enabled: true, counts: {}, jobs: [{ ...JOB, state: 'weird' }, JOB] }).jobs).toEqual([JOB]);
  });

  it('should ignore a count that is not a number', () => {
    expect(jobsFromResponse({ enabled: true, counts: { queued: 'many', done: 3 }, jobs: [] }).counts).toEqual({ done: 3 });
  });

  it('should report disabled when the gateway says the ledger is off', () => {
    expect(jobsFromResponse({ enabled: false, counts: {}, jobs: [] }).enabled).toBe(false);
  });
});

describe('nextStep', () => {
  it('should tell the person to fix the cause and send again when a job failed', () => {
    expect(nextStep({ state: 'failed', recoveries: 0 })).toContain('send the ticket again');
  });

  it('should say the run was cut off twice when a quarantined job was recovered before', () => {
    expect(nextStep({ state: 'quarantined', recoveries: 1 })).toContain('cut off twice');
  });

  it.each([['queued'], ['running'], ['done']] as const)('should offer nothing for a %s job', (state) => {
    expect(nextStep({ state, recoveries: 0 })).toBeUndefined();
  });
});

describe('ageText', () => {
  const NOW = Date.parse('2026-10-22T12:00:00.000Z');

  it.each([
    ['2026-10-22T11:59:40.000Z', 'just now'],
    ['2026-10-22T11:55:00.000Z', '5 min ago'],
    ['2026-10-22T09:00:00.000Z', '3 h ago'],
    ['2026-10-18T12:00:00.000Z', '4 days ago'],
    ['not a date', 'unknown'],
  ])('should read %s as %s', (iso, expected) => {
    expect(ageText(iso, NOW)).toBe(expected);
  });
});

describe('pausedLine', () => {
  it('should name who paused and how many tickets wait when the queue is paused', () => {
    expect(pausedLine({ pausedBy: 'ann', counts: { queued: 2 } })).toBe('The queue is paused by ann. 2 tickets are waiting; none starts until it is resumed.');
  });

  it('should say nothing when the queue runs', () => {
    expect(pausedLine({ counts: { queued: 2 } })).toBeUndefined();
  });

  it('should read pausedBy from the gateway answer and ignore a non-string value', () => {
    expect([jobsFromResponse({ enabled: true, pausedBy: 'ann', counts: {}, jobs: [] }).pausedBy, jobsFromResponse({ enabled: true, pausedBy: 7, counts: {}, jobs: [] }).pausedBy]).toEqual(['ann', undefined]);
  });
});

describe('queueBadge', () => {
  it('should count waiting and running jobs when the queue runs', () => {
    expect(queueBadge({ enabled: true, counts: { queued: 3, running: 1 } })).toBe('Queue: 3 waiting, 1 running');
  });

  it('should say who paused it even when the ledger is off', () => {
    expect(queueBadge({ enabled: false, pausedBy: 'ann', counts: {} })).toBe('Queue: paused by ann');
  });

  it('should show nothing when the ledger is off and the queue runs', () => {
    expect(queueBadge({ enabled: false, counts: {} })).toBeUndefined();
  });
});

describe('lastOutputText', () => {
  const NOW = Date.parse('2026-10-29T09:05:00.000Z');

  it('should give seconds under two minutes and minutes after', () => {
    expect([lastOutputText({ state: 'running', lastOutputAt: '2026-10-29T09:04:15.000Z' }, NOW), lastOutputText({ state: 'running', lastOutputAt: '2026-10-29T08:55:00.000Z' }, NOW)]).toEqual(['Last output 45 s ago', 'Last output 10 min ago']);
  });

  it('should say nothing for a job that is not running', () => {
    expect(lastOutputText({ state: 'done', lastOutputAt: '2026-10-29T09:04:15.000Z' }, NOW)).toBeUndefined();
  });
});

const ROW: JobSummary = { id: 'j', key: 'K', source: 's', summary: 'x', state: 'done', attempts: 1, recoveries: 0, createdAt: '2026-10-30T09:00:00.000Z', updatedAt: '2026-10-30T09:00:00.000Z' };
const RUNNING: JobSummary = { ...ROW, id: 'run', key: 'RUN-1', state: 'running' };
const SHIPPED: JobSummary = { ...ROW, id: 'ok', key: 'OK-1', result: 'branch ai-factory/ok-1 pushed (no pull request provider)', delivered: true };
const UNCHANGED: JobSummary = { ...ROW, id: 'same', key: 'SAME-1', result: 'no changes were needed', delivered: false };
const HELD: JobSummary = { ...ROW, id: 'held', key: 'HELD-1', state: 'quarantined', result: 'held (VERIFY_FAILED): verify failed' };
const NO_RESULT: JobSummary = { ...ROW, id: 'bare', key: 'BARE-1' };

describe('isDelivered', () => {
  it('should count a job when the gateway marked it delivered', () => {
    expect(isDelivered(SHIPPED)).toBe(true);
  });

  it.each([[HELD], [NO_RESULT], [RUNNING], [UNCHANGED]])('should not count %j when the gateway did not mark it delivered', (job) => {
    expect(isDelivered(job)).toBe(false);
  });
});

describe('visibleJobs', () => {
  it('should fold finished rows and count them when nothing is picked', () => {
    expect(visibleJobs([RUNNING, SHIPPED, HELD], { delivered: false, showFinished: false })).toEqual({ shown: [RUNNING], hiddenFinished: 2 });
  });

  it('should show every row when the person asks for the finished ones', () => {
    expect(visibleJobs([RUNNING, SHIPPED], { delivered: false, showFinished: true })).toEqual({ shown: [RUNNING, SHIPPED], hiddenFinished: 0 });
  });

  it('should show every row the gateway sent when a state tile is picked', () => {
    expect(visibleJobs([HELD], { state: 'quarantined', delivered: false, showFinished: false })).toEqual({ shown: [HELD], hiddenFinished: 0 });
  });

  it('should show only delivered rows when Delivered is picked', () => {
    expect(visibleJobs([RUNNING, SHIPPED, HELD, NO_RESULT], { delivered: true, showFinished: false })).toEqual({ shown: [SHIPPED], hiddenFinished: 0 });
  });
});

describe('deliveredLine', () => {
  it('should say how many finished tickets were delivered', () => {
    expect(deliveredLine([RUNNING, SHIPPED, HELD, NO_RESULT])).toBe('1 of 3 finished tickets delivered');
  });

  it('should use the singular for one finished ticket', () => {
    expect(deliveredLine([SHIPPED])).toBe('1 of 1 finished ticket delivered');
  });

  it('should say nothing before any ticket has finished', () => {
    expect(deliveredLine([RUNNING])).toBeUndefined();
  });
});

const TRAIL = { runId: 'ticket-to-pr:K:ab', steps: [{ step: 'triage', state: 'passed', attempt: 1, maxAttempts: 1 }, { step: 'verify', state: 'failed', attempt: 3, maxAttempts: 3 }], fault: { code: 'VERIFY_FAILED', action: 'Read the check output.' } };

describe('trailOf', () => {
  it('should read the steps and the fault when the trail has the right shape', () => {
    expect(trailOf(TRAIL)).toEqual({ steps: TRAIL.steps, fault: TRAIL.fault });
  });

  it.each([[null], ['x'], [{ steps: 'no' }], [{ steps: [{ step: 'verify', state: 'exploded' }] }], [{ steps: [42] }]])('should drop the bad trail %j', (value) => {
    expect(trailOf(value)).toBeUndefined();
  });

  it('should keep the steps and leave out a fault of the wrong shape', () => {
    expect(trailOf({ steps: [], fault: { code: 7 } })).toEqual({ steps: [] });
  });
});

describe('settledTrail', () => {
  it('should show a step left running as failed when the job itself failed', () => {
    expect(settledTrail({ steps: [{ step: 'verify', state: 'running', attempt: 1, maxAttempts: 3 }] }, 'failed').steps[0]?.state).toBe('failed');
  });

  it('should leave a running step alone while the job still runs', () => {
    expect(settledTrail({ steps: [{ step: 'verify', state: 'running' }] }, 'running').steps[0]?.state).toBe('running');
  });
});

describe('tryText', () => {
  it('should name the try count of the step that retries', () => {
    expect(tryText({ steps: TRAIL.steps as never })).toBe('Try 3 of 3 (verify)');
  });

  it('should say nothing when no step may retry', () => {
    expect(tryText({ steps: [{ step: 'triage', state: 'passed', attempt: 1, maxAttempts: 1 }] })).toBeUndefined();
  });
});

describe('jobsFromResponse with a trail', () => {
  it('should keep a good trail and drop a bad one without losing the job', () => {
    const body = { enabled: true, counts: {}, jobs: [{ ...JOB, trail: TRAIL }, { ...JOB, id: 'job-2', trail: { steps: 'bad' } }] };

    expect(jobsFromResponse(body).jobs.map((job) => [job.id, job.trail?.fault?.code])).toEqual([
      ['job-1', 'VERIFY_FAILED'],
      ['job-2', undefined],
    ]);
  });
});

const PANEL_REJECT = { attempt: 1, provider: 'agent:reviewer+agent:verifier', approved: false, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: false, findings: 2 }] };
const PANEL_APPROVE = { attempt: 2, provider: 'agent:reviewer+agent:verifier', approved: true, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: true, findings: 0 }] };

describe('reviewLine', () => {
  it('should name the rejecting reviewer and its finding count when a panel rejects', () => {
    expect(reviewLine(PANEL_REJECT)).toBe('Try 1: rejected by verifier (2 findings)');
  });

  it('should name every reviewer when the panel approves', () => {
    expect(reviewLine(PANEL_APPROVE)).toBe('Try 2: approved by reviewer, verifier');
  });

  it('should name the gate when a score-based gate decided', () => {
    expect(reviewLine({ attempt: 1, provider: 'keyword', approved: true })).toBe('Try 1: approved by the keyword gate');
  });

  it('should use the singular for one finding', () => {
    expect(reviewLine({ ...PANEL_REJECT, verdicts: [{ reviewer: 'reviewer', approved: false, findings: 1 }] })).toBe('Try 1: rejected by reviewer (1 finding)');
  });
});

describe('trailOf with reviews', () => {
  it('should read each review and leave out one of the wrong shape', () => {
    const trail = trailOf({ steps: [{ step: 'verify', state: 'passed', attempt: 2, maxAttempts: 3, reviews: [PANEL_REJECT, { attempt: 'x' }, PANEL_APPROVE] }] });

    expect(trail?.steps[0]?.reviews).toEqual([PANEL_REJECT, PANEL_APPROVE]);
  });

  it('should give the newest review as the latest', () => {
    const trail = trailOf({ steps: [{ step: 'verify', state: 'passed', reviews: [PANEL_REJECT, PANEL_APPROVE] }] });

    expect(trail === undefined ? undefined : latestReview(trail)).toEqual(PANEL_APPROVE);
  });
});

describe('a job whose plan waits at its gate', () => {
  const AWAITING: JobSummary = { ...JOB, key: 'PROJ-9', state: 'done', lastError: undefined, result: 'waiting for a person to review the plan at gate ticket-to-pr:PROJ-9:abcd1234', awaitingReview: true };

  it('should read as waiting for plan review when the gateway marks it awaiting review', () => {
    expect(jobStateLabel(AWAITING)).toBe('Waiting for plan review');
  });

  it('should tell the person to approve or edit the plan when the gateway marks it awaiting review', () => {
    expect(nextStep(AWAITING)).toBe('Its gate is listed under Waiting on you. Approve the plan, or edit it and confirm, with the gate calls in the Human gates guide (Docs). No code is written until then.');
  });

  it('should stay in view with the waiting jobs and out of the finished count when nothing is picked', () => {
    expect([visibleJobs([AWAITING], { delivered: false, showFinished: false }), deliveredLine([AWAITING])]).toEqual([{ shown: [AWAITING], hiddenFinished: 0 }, undefined]);
  });
});

describe('a job whose plan is being carried on after review', () => {
  const RESUMING: JobSummary = { ...JOB, key: 'PROJ-10', state: 'done', lastError: undefined, result: 'plan approved at gate ticket-to-pr:PROJ-10:abcd1234; the run is going on as job plan-resume:ticket-to-pr:PROJ-10:abcd1234', planInProgress: true };

  it('should read as in progress, stay in view and stay out of the finished count when the gateway marks it', () => {
    expect([jobStateLabel(RESUMING), visibleJobs([RESUMING], { delivered: false, showFinished: false }), deliveredLine([RESUMING])]).toEqual(['In progress after plan review', { shown: [RESUMING], hiddenFinished: 0 }, undefined]);
  });
});
