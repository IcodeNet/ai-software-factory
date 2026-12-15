import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import type { JobSummary } from '../ledger/job-ledger';
import type { RedactedWorkEvent } from '../ports/work-event';
import { inboxRouter, inboxRouters, type InboxSources } from './http';
import { makeMockHeldJob } from './__mocks__/makeMockHeldJob.mock';
import { makeMockPendingGate } from './__mocks__/makeMockPendingGate.mock';

const EVENT: RedactedWorkEvent = { id: 'DEF-1', kind: 'defect', source: 'generic-json', receivedAt: '2026-12-01T07:59:00.000Z', title: 'Login page times out', body: 'It spins.', links: [], fingerprint: 'generic-json:DEF-1', correlationId: 'DEF-1', hops: 0, revision: 0, redacted: true };
const READ_TOKEN = 'invented-read-1';
const AUTH = `Bearer ${READ_TOKEN}`;

function held(jobs: JobSummary[], total = jobs.length): { total: number; jobs: JobSummary[] } {
  return { total, jobs };
}

function makeApp(sources: Partial<InboxSources> = {}) {
  const app = express();
  const gates: InboxSources['gates'] = { listPending: async () => [], resumePoint: async () => undefined };
  app.use(inboxRouter({ gates, ...sources }, READ_TOKEN));
  return app;
}

describe('inboxRouter', () => {
  it('should refuse a request without the read token', async () => {
    const response = await request(makeApp()).get('/inbox');

    expect([response.status, response.body]).toEqual([401, { error: 'invalid or missing read token' }]);
  });

  it('should return gates and held runs oldest first with counts when both sources have items', async () => {
    const gates: InboxSources['gates'] = {
      listPending: async () => [makeMockPendingGate()],
      resumePoint: async () => ({ workflowId: 'defect-responder', stepId: 'gate', event: EVENT, previous: {} }),
    };

    const response = await request(makeApp({ gates, jobs: { latestHeld: () => held([makeMockHeldJob()]) } })).get('/inbox').set('Authorization', AUTH);

    expect([response.status, response.body.items.map((item: { ticket: string }) => item.ticket), response.body.items[0].title, response.body.counts, response.body.notes]).toEqual([
      200,
      ['DEF-1', 'ACME-7'],
      'Defect fix waits for a decision: Login page times out',
      { gate: 1, quarantined: 1, 'held-for-risk': 0 },
      [],
    ]);
  });

  it('should ask the ledger for at most 200 held jobs', async () => {
    const latestHeld = vi.fn(() => held([]));

    await request(makeApp({ jobs: { latestHeld } })).get('/inbox').set('Authorization', AUTH);

    expect(latestHeld).toHaveBeenCalledWith(200);
  });

  it('should say held runs are not listed when the job ledger is off', async () => {
    const response = await request(makeApp()).get('/inbox').set('Authorization', AUTH);

    expect(response.body.notes).toEqual(['The job ledger is off, so stopped and held runs are not listed; only gates are. Turn on JOB_LEDGER_ENABLED to list them.']);
  });

  it('should say the list is cut when more runs are held than it reads', async () => {
    const response = await request(makeApp({ jobs: { latestHeld: () => held([], 250) } })).get('/inbox').set('Authorization', AUTH);

    expect(response.body.notes).toEqual(['Only the newest 200 of 250 held runs are listed.']);
  });
});

describe('inboxRouter with a corrupt resume point', () => {
  it('should still list the gate with its plain title when the resume point cannot be read', async () => {
    const gates: InboxSources['gates'] = {
      listPending: async () => [makeMockPendingGate()],
      resumePoint: async () => {
        throw new SyntaxError('Unexpected token');
      },
    };

    const response = await request(makeApp({ gates })).get('/inbox').set('Authorization', AUTH);

    expect([response.status, response.body.items[0].title]).toEqual([200, 'Defect fix waits for a decision: the work for DEF-1']);
  });
});

describe('inboxRouters', () => {
  it('should mount nothing when the read token is unset', () => {
    expect(inboxRouters({ gates: { listPending: async () => [], resumePoint: async () => undefined } }, undefined)).toEqual([]);
  });
});
