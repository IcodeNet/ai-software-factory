import http from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../gateway/app';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { ScanRunStore } from '../scan/schedule';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { makeMockRunEventInput } from './__mocks__/makeMockRunEventInput.mock';
import { formatSseFrame, withLastOutput, type MetricsSources } from './http';
import { SqliteEventLog } from './sqlite-event-log';

const WEBHOOK_SECRET = 'test-secret-0123456789';
const READ_TOKEN = 'read-token-0123456789';

function makeApp(log: SqliteEventLog, withEvents = true) {
  return createApp({
    logger: makeMockLogger(),
    webhookSecret: WEBHOOK_SECRET,
    bodyLimit: '1kb',
    isReady: () => true,
    submit: () => 'accepted',
    events: withEvents ? { reader: log, readToken: READ_TOKEN } : undefined,
  });
}

/** Opens the stream on a real socket and resolves with the body once `frames` events have arrived. */
function readStream(server: http.Server, headers: Record<string, string>, frames: number, afterOpen: () => void = () => undefined): Promise<string> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/events', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        body += chunk;
        if ((body.match(/^id: /gm) ?? []).length >= frames) {
          req.destroy();
          resolve(body);
        }
      });
      afterOpen();
    });
    req.on('error', reject);
  });
}

describe('event routes', () => {
  let log: SqliteEventLog;

  beforeEach(() => {
    let next = 0;
    log = new SqliteEventLog(':memory:', makeMockLogger(), {
      newId: () => {
        next += 1;
        return `evt-${next}`;
      },
    });
  });

  afterEach(() => {
    log.close();
  });

  it('should answer 404 when no read token is configured', async () => {
    const response = await request(makeApp(log, false)).get('/runs').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(response.status).toBe(404);
  });

  it('should answer 401 when the bearer token is wrong', async () => {
    const response = await request(makeApp(log)).get('/runs').set('Authorization', 'Bearer read-token-0123456780');

    expect(response.status).toBe(401);
    expect(response.body).toEqual({ error: 'invalid or missing read token' });
  });

  it('should answer 401 when the webhook secret is sent instead of the read token', async () => {
    const response = await request(makeApp(log)).get('/runs').set('Authorization', `Bearer ${WEBHOOK_SECRET}`);

    expect(response.status).toBe(401);
  });

  it('should answer 401 when the token is sent in the query string', async () => {
    const response = await request(makeApp(log)).get(`/runs?token=${READ_TOKEN}`);

    expect(response.status).toBe(401);
  });

  it('should list runs when the read token is correct', async () => {
    log.emit(makeMockRunEventInput({ type: 'run.started', step: undefined }));

    const response = await request(makeApp(log)).get('/runs').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      runs: [{ runId: 'run-1', workflow: 'ticket-to-pr', status: 'running', startedAt: '2026-10-22T09:00:00.000Z', lastEventAt: '2026-10-22T09:00:00.000Z', eventCount: 1 }],
    });
  });

  it('should answer 400 when the run limit is out of range', async () => {
    const response = await request(makeApp(log)).get('/runs?limit=0').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(response.status).toBe(400);
  });

  it('should return the run and its events when the run exists', async () => {
    log.emit(makeMockRunEventInput());

    const response = await request(makeApp(log)).get('/runs/run-1').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(response.status).toBe(200);
    expect(response.body.events).toEqual([{ seq: 1, id: 'evt-1', type: 'step.started', runId: 'run-1', workflow: 'ticket-to-pr', step: 'triage', timestamp: '2026-10-22T09:00:00.000Z', payload: {} }]);
  });

  it('should answer 404 when the run does not exist', async () => {
    const response = await request(makeApp(log)).get('/runs/run-missing').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(response.status).toBe(404);
  });

  it('should refuse writes when a client posts to an event route', async () => {
    const response = await request(makeApp(log)).post('/runs').set('Authorization', `Bearer ${READ_TOKEN}`).send({});

    expect(response.status).toBe(404);
  });

  it('should answer 400 when Last-Event-ID is not a number', async () => {
    const response = await request(makeApp(log)).get('/events').set('Authorization', `Bearer ${READ_TOKEN}`).set('Last-Event-ID', 'abc');

    expect(response.status).toBe(400);
  });

  describe('GET /events', () => {
    let server: http.Server;

    beforeEach(async () => {
      server = http.createServer(makeApp(log));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    });

    afterEach(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    it('should replay only the events after Last-Event-ID when a client reconnects', async () => {
      log.emit(makeMockRunEventInput({ step: 'triage' }));
      log.emit(makeMockRunEventInput({ step: 'recall' }));
      log.emit(makeMockRunEventInput({ step: 'implement' }));

      const body = await readStream(server, { Authorization: `Bearer ${READ_TOKEN}`, 'Last-Event-ID': '1' }, 2);

      expect(body.match(/^id: \d+$/gm)).toEqual(['id: 2', 'id: 3']);
    });

    it('should push a new event live when it is emitted after the client connects', async () => {
      const body = await readStream(server, { Authorization: `Bearer ${READ_TOKEN}` }, 1, () => log.emit(makeMockRunEventInput({ step: 'verify' })));

      expect(body).toContain('event: step.started\n');
      expect(body).toContain('"step":"verify"');
    });

    it('should send no history when the client connects without Last-Event-ID', async () => {
      log.emit(makeMockRunEventInput({ step: 'old' }));

      const body = await readStream(server, { Authorization: `Bearer ${READ_TOKEN}` }, 1, () => log.emit(makeMockRunEventInput({ step: 'new' })));

      expect(body.match(/^id: \d+$/gm)).toEqual(['id: 2']);
    });
  });
});

describe('formatSseFrame', () => {
  it('should use the sequence number as the event id when framing an event', () => {
    expect(formatSseFrame({ seq: 7, id: 'evt-7', type: 'run.finished', runId: 'run-1', workflow: 'ticket-to-pr', outcome: 'failed', timestamp: '2026-10-22T09:00:00.000Z', payload: {} })).toBe(
      'id: 7\nevent: run.finished\ndata: {"seq":7,"id":"evt-7","type":"run.finished","runId":"run-1","workflow":"ticket-to-pr","outcome":"failed","timestamp":"2026-10-22T09:00:00.000Z","payload":{}}\n\n',
    );
  });
});

describe('GET /jobs', () => {
  const AUTH = { Authorization: `Bearer ${READ_TOKEN}` };
  let log: SqliteEventLog;
  let ledger: SqliteJobLedger;

  function appWith(jobs: SqliteJobLedger | undefined) {
    return createApp({ logger: makeMockLogger(), webhookSecret: WEBHOOK_SECRET, bodyLimit: '1kb', isReady: () => true, submit: () => 'accepted', events: { reader: log, readToken: READ_TOKEN, jobs } });
  }

  beforeEach(() => {
    log = new SqliteEventLog(':memory:', makeMockLogger());
    let tick = 0;
    ledger = new SqliteJobLedger(':memory:', { now: () => new Date(Date.UTC(2026, 9, 22, 9, 0, (tick += 1))), newId: () => `job-${tick}` });
    const first = ledger.record('PROJ-1', { source: 'jira-or-ado', summary: 'Add greet helper', payload: { description: 'customer text should never leave' } });
    ledger.claim(first);
    ledger.finish(first, 'failed', 'verify failed');
    ledger.record('PROJ-2', { source: 'jira-or-ado', summary: 'Second ticket', payload: {} });
  });

  afterEach(() => {
    ledger.close();
    log.close();
  });

  it('should answer 401 when the read token is missing', async () => {
    const response = await request(appWith(ledger)).get('/jobs');

    expect(response.status).toBe(401);
  });

  it('should list the counts and the newest job first when the token is right', async () => {
    const response = await request(appWith(ledger)).get('/jobs').set(AUTH);

    expect([response.status, response.body.enabled, response.body.counts, response.body.jobs.map((job: { key: string }) => job.key)]).toEqual([200, true, { queued: 1, running: 0, done: 0, failed: 1, quarantined: 0 }, ['PROJ-2', 'PROJ-1']]);
  });

  it('should list only one state when the state is asked for', async () => {
    const response = await request(appWith(ledger)).get('/jobs?state=failed').set(AUTH);

    expect(response.body.jobs.map((job: { key: string; lastError: string }) => [job.key, job.lastError])).toEqual([['PROJ-1', 'verify failed']]);
  });

  it('should mark a job delivered only when it is done with a pull request or a pushed branch', async () => {
    const shipped = ledger.record('PROJ-3', { source: 'jira-or-ado', summary: 'Third ticket', payload: {} });
    ledger.finish(shipped, 'done', undefined, 'branch ai-factory/proj-3 pushed (no pull request provider)');
    const unchanged = ledger.record('PROJ-4', { source: 'jira-or-ado', summary: 'Fourth ticket', payload: {} });
    ledger.finish(unchanged, 'done', undefined, 'no changes were needed');

    const response = await request(appWith(ledger)).get('/jobs?state=done').set(AUTH);

    expect(response.body.jobs.map((job: { key: string; delivered: boolean }) => [job.key, job.delivered])).toEqual([['PROJ-4', false], ['PROJ-3', true]]);
  });

  it('should give a job the step trail of its newest run, with the try count and the fault', async () => {
    const runId = 'ticket-to-pr:PROJ-1:ab12cd34';
    log.emit(makeMockRunEventInput({ runId, step: 'verify', payload: { attempt: 2, maxAttempts: 3 } }));
    log.emit(makeMockRunEventInput({ runId, type: 'step.failed', step: 'verify', payload: { attempt: 2, maxAttempts: 3, cause: 'failed', fault: { code: 'VERIFY_FAILED', retry: 'after_human', severity: 'error', action: 'Read the check output.' } } }));

    const response = await request(appWith(ledger)).get('/jobs').set(AUTH);

    expect(response.body.jobs.map((job: { key: string; trail?: unknown }) => [job.key, job.trail])).toEqual([
      ['PROJ-2', undefined],
      ['PROJ-1', { runId, steps: [{ step: 'verify', state: 'failed', attempt: 2, maxAttempts: 3 }], fault: { code: 'VERIFY_FAILED', action: 'Read the check output.' } }],
    ]);
  });

  it('should never send the ticket payload when jobs are listed', async () => {
    const response = await request(appWith(ledger)).get('/jobs').set(AUTH);

    expect(JSON.stringify(response.body)).not.toContain('customer text');
  });

  it.each([['state=banana'], ['limit=0'], ['limit=201'], ['limit=abc']])('should answer 400 for the bad query %s', async (query) => {
    const response = await request(appWith(ledger)).get(`/jobs?${query}`).set(AUTH);

    expect(response.status).toBe(400);
  });

  it('should answer 200 with enabled false when the ledger is off', async () => {
    const response = await request(appWith(undefined)).get('/jobs').set(AUTH);

    expect([response.status, response.body]).toEqual([200, { enabled: false, pausedBy: null, counts: {}, jobs: [] }]);
  });

  it('should name who paused the queue when it is paused', async () => {
    const app = createApp({ logger: makeMockLogger(), webhookSecret: WEBHOOK_SECRET, bodyLimit: '1kb', isReady: () => true, submit: () => 'accepted', events: { reader: log, readToken: READ_TOKEN, jobs: undefined, queuePausedBy: () => 'ann' } });

    const response = await request(app).get('/jobs').set(AUTH);

    expect(response.body.pausedBy).toBe('ann');
  });
});

describe('GET /scans', () => {
  const AUTH = { Authorization: `Bearer ${READ_TOKEN}` };
  let log: SqliteEventLog;
  let store: ScanRunStore;

  function appWith(scans: ScanRunStore | undefined) {
    return createApp({ logger: makeMockLogger(), webhookSecret: WEBHOOK_SECRET, bodyLimit: '1kb', isReady: () => true, submit: () => 'accepted', events: { reader: log, readToken: READ_TOKEN, scans } });
  }

  beforeEach(() => {
    log = new SqliteEventLog(':memory:', makeMockLogger());
    let tick = 0;
    store = new ScanRunStore(':memory:', { now: () => new Date(Date.UTC(2026, 9, 24, 9, 0, (tick += 1))) });
    store.start('s1', 'testing', 'command', true);
    store.finish('s1', { status: 'done', findings: 4, ticketsCreated: 2, heldBack: 1, duplicates: 1 });
    store.start('s2', 'security', 'command', false);
    store.finish('s2', { status: 'failed', error: 'scanner command unavailable: not found' });
  });

  afterEach(() => {
    store.close();
    log.close();
  });

  it('should answer 401 when the read token is missing', async () => {
    expect((await request(appWith(store)).get('/scans')).status).toBe(401);
  });

  it('should list the newest run first with its counts and error', async () => {
    const response = await request(appWith(store)).get('/scans').set(AUTH);

    expect([response.status, response.body.enabled, response.body.runs.map((run: { id: string; status: string; error?: string }) => [run.id, run.status, run.error])]).toEqual([200, true, [['s2', 'failed', 'scanner command unavailable: not found'], ['s1', 'done', undefined]]]);
  });

  it('should honour the limit', async () => {
    const response = await request(appWith(store)).get('/scans?limit=1').set(AUTH);

    expect(response.body.runs).toHaveLength(1);
  });

  it.each([['limit=0'], ['limit=201'], ['limit=abc']])('should answer 400 for the bad query %s', async (query) => {
    expect((await request(appWith(store)).get(`/scans?${query}`).set(AUTH)).status).toBe(400);
  });

  it('should answer 200 with enabled false when scans are off', async () => {
    const response = await request(appWith(undefined)).get('/scans').set(AUTH);

    expect([response.status, response.body]).toEqual([200, { enabled: false, runs: [] }]);
  });
});

describe('withLastOutput', () => {
  it('should add the run progress time to the running job whose key is the run event id', () => {
    const jobs = [
      { key: 'PROJ-1', state: 'running' },
      { key: 'PROJ-2', state: 'queued' },
    ];

    const result = withLastOutput(jobs, [{ runId: 'ticket-to-pr:PROJ-1:ab12cd34', at: '2026-10-29T09:00:00.000Z' }, { runId: 'ticket-to-pr:PROJ-2:ef56ab78', at: '2026-10-29T09:01:00.000Z' }]);

    expect(result).toEqual([
      { key: 'PROJ-1', state: 'running', lastOutputAt: '2026-10-29T09:00:00.000Z' },
      { key: 'PROJ-2', state: 'queued' },
    ]);
  });

  it('should match a key that itself holds a colon', () => {
    expect(withLastOutput([{ key: 'generic-json:chk-7', state: 'running' }], [{ runId: 'defect-responder:generic-json:chk-7:ab12cd34', at: '2026-10-29T09:00:00.000Z' }])).toEqual([{ key: 'generic-json:chk-7', state: 'running', lastOutputAt: '2026-10-29T09:00:00.000Z' }]);
  });
});

describe('GET /metrics/summary', () => {
  const NOW = new Date('2026-12-03T00:00:00.000Z');
  let ledger: SqliteJobLedger;
  let log: SqliteEventLog;
  let acceptedAt = new Date('2026-11-20T09:00:00.000Z');

  function appWith(metrics: MetricsSources | undefined) {
    return createApp({ logger: makeMockLogger(), webhookSecret: WEBHOOK_SECRET, bodyLimit: '1kb', isReady: () => true, submit: () => 'accepted', events: { reader: log, readToken: READ_TOKEN, metrics, now: () => NOW } });
  }

  beforeEach(() => {
    acceptedAt = new Date('2026-10-01T09:00:00.000Z');
    ledger = new SqliteJobLedger(':memory:', { now: () => acceptedAt });
    ledger.record('ACME-0', { source: 'jira-or-ado', summary: 'Accepted before the window', payload: {} });
    acceptedAt = new Date('2026-11-20T09:00:00.000Z');
    log = new SqliteEventLog(':memory:', makeMockLogger());
  });

  afterEach(() => {
    ledger.close();
    log.close();
  });

  it('should refuse the request when the read token is missing', async () => {
    const res = await request(appWith(undefined)).get('/metrics/summary');

    expect(res.status).toBe(401);
  });

  it.each([['366'], ['0'], ['abc'], ['1.5']])('should refuse the request when days is %s', async (days) => {
    const res = await request(appWith(undefined)).get(`/metrics/summary?days=${days}`).set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(res.status).toBe(400);
    expect(res.body).toEqual({ error: 'days must be a whole number from 1 to 365' });
  });

  it('should report the kept days when the window is longer than retention', async () => {
    const res = await request(appWith({ jobs: ledger, runEvents: log, retention: { jobsDays: 30, eventsDays: 30 } })).get('/metrics/summary?days=90').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect([res.body.coverage, res.body.partial]).toEqual([{ jobsDays: 30, runsDays: 30, costDays: 90 }, true]);
  });

  it('should summarise the last 30 days from the ledger and the run events when no days are given', async () => {
    const id = ledger.record('ACME-1', { source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item', item: { id: 'ACME-1' } } });
    ledger.finish(id, 'done', undefined, 'pull request https://example.test/acme/widgets/pull/7');
    const defect = ledger.record('BUG-1', { source: 'error-monitor', summary: 'Crash on save', payload: { kind: 'event', event: { kind: 'defect' } } });
    ledger.finish(defect, 'done', undefined, 'pull request https://example.test/acme/widgets/pull/8');
    log.emit(makeMockRunEventInput({ runId: 'ticket-to-pr:ACME-1:a1', timestamp: '2026-11-20T09:01:00.000Z', payload: { attempt: 1 } }));
    log.emit(makeMockRunEventInput({ runId: 'ticket-to-pr:ACME-1:a1', type: 'run.finished', step: undefined, outcome: 'succeeded', timestamp: '2026-11-20T09:02:00.000Z' }));

    const res = await request(appWith({ jobs: ledger, runEvents: log })).get('/metrics/summary').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.window).toEqual({ from: '2026-11-03T00:00:00.000Z', to: '2026-12-03T00:00:00.000Z', days: 30 });
    expect(res.body.jobs).toEqual({ counts: { queued: 0, running: 0, done: 2, failed: 0, quarantined: 0 }, finished: 2, finishedTickets: 1 });
    expect(res.body.delivered).toEqual({ count: 1, share: 1 });
    expect(res.body.attempts).toEqual({ finishedRuns: 1, median: 1, repairedShare: 0 });
    expect(res.body.cost).toBeNull();
    expect(res.body.reasons.cost).toBe('cost tracking is off (COST_PRICING_PATH)');
    expect([res.body.autonomy, res.body.interventions.gateDecisions]).toEqual([{ finished: 1, handsOff: 1, rate: 1 }, null]);
  });

  it('should count a stored steering note and leave its ticket out of hands-off when the ledger is wired for steers', async () => {
    const id = ledger.record('ACME-1', { source: 'jira-or-ado', summary: 'Add greet helper', payload: { kind: 'work-item', item: { id: 'ACME-1' } } });
    ledger.finish(id, 'done', undefined, 'pull request https://example.test/acme/widgets/pull/7');
    ledger.recordSteer('ticket-to-pr:ACME-1:a1', 'river.lead', 30);

    const res = await request(appWith({ jobs: ledger, steers: ledger, runEvents: log })).get('/metrics/summary').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect([res.body.interventions.steers, res.body.autonomy]).toEqual([1, { finished: 1, handsOff: 0, rate: 0 }]);
  });

  it('should give null job figures when no sources are wired', async () => {
    const res = await request(appWith(undefined)).get('/metrics/summary?days=7').set('Authorization', `Bearer ${READ_TOKEN}`);

    expect(res.status).toBe(200);
    expect(res.body.jobs).toBeNull();
    expect(res.body.reasons.jobs).toBe('the job ledger is off (JOB_LEDGER_ENABLED)');
  });
});
