import type { NextFunction, Request, RequestHandler, Response } from 'express';
import express from 'express';
import { secretsMatch } from '../lib/secret-compare';
import type { Logger } from '../logging/logger';
import { JOB_STATES, type JobListing, type JobState, type WindowJob } from '../ledger/job-ledger';
import { isAwaitingReviewJob, isDeliveredJob, isPlanInProgressJob } from '../gateway/job-result';
import type { ScanRunRecord } from '../scan/schedule';
import { eventIdOf, RUN_ID_PATTERN, type RunEvent, type RunEventReader, type RunSummary } from '../ports/run-event';
import { runTrail, type RunTrail } from './run-trail';
import type { RunCostRow } from '../cost/sqlite-run-cost-store';
import { DEFAULT_METRIC_DAYS, MAX_METRIC_DAYS, MAX_METRIC_EVENTS, summariseMetrics } from '../metrics/summary';

/** What the `/jobs` route needs from the job ledger; absent when the ledger is off. */
export interface JobListReader {
  list: (options: { state?: JobState; limit: number }) => JobListing;
}

/** What the `/scans` route needs from the scan store; absent when scans are off. */
export interface ScanListReader {
  recent: (limit: number) => ScanRunRecord[];
}

/** What `/metrics/summary` reads; each part absent when its store is off. */
export interface MetricsSources {
  jobs?: { createdBetween: (fromIso: string, toIso: string) => WindowJob[] } | undefined;
  runEvents?: { runsTouchedBetween: (fromIso: string, toIso: string, limit: number) => RunEvent[] } | undefined;
  costs?: { since: (days: number, now?: Date) => RunCostRow[] } | undefined;
  gates?: { answeredBetween: (fromIso: string, toIso: string) => number } | undefined;
  /** Steering notes kept in the job ledger; absent when it is off. */
  steers?: { steersBetween: (fromIso: string, toIso: string) => ReadonlyArray<{ key: string }> } | undefined;
  /** JOB_LEDGER_RETENTION_DAYS and EVENTS_RETENTION_DAYS, so a window longer than what is kept says so. */
  retention?: { jobsDays?: number | undefined; eventsDays?: number | undefined };
}

export interface EventsRouterOptions {
  reader: RunEventReader;
  jobs?: JobListReader | undefined;
  scans?: ScanListReader | undefined;
  /** Who paused the job queue, if anyone; shown on `/jobs` so every screen can say work is held. */
  queuePausedBy?: () => string | undefined;
  /** Last progress time of each live run, so a running job can show how long its agent has been silent. */
  liveProgress?: () => readonly { runId: string; at: string }[];
  metrics?: MetricsSources | undefined;
  /** Injected so tests can pin the window. */
  now?: () => Date;
  readToken: string;
  logger: Logger;
  heartbeatMs?: number;
  maxClients?: number;
}

const REPLAY_BATCH = 500;
const DEFAULT_RUN_LIMIT = 50;
const MAX_RUN_LIMIT = 200;
const LAST_EVENT_ID = /^\d{1,15}$/;
const DAY_MS = 86_400_000;

function parseDays(value: unknown): number | undefined {
  if (value === undefined) return DEFAULT_METRIC_DAYS;
  if (typeof value !== 'string' || !/^\d{1,3}$/.test(value)) return undefined;
  const days = Number(value);
  return days >= 1 && days <= MAX_METRIC_DAYS ? days : undefined;
}


function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/** The read-token check shared by every read-only route (`/events`, `/runs`, `/jobs`, `/scans`, `/metrics`, `/inbox`, `/cost`, `/pr-templates`); answers 401 on a missing or wrong bearer token. */
export function requireReadToken(readToken: string): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const token = bearerToken(req);
    if (token === undefined || !secretsMatch(token, readToken)) {
      res.status(401).json({ error: 'invalid or missing read token' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  };
}

/** Run ids are `<workflow>:<event id>:<suffix>`; a running job whose key matches the event id gets that run's last progress time. */
export function withLastOutput<T extends { key: string; state: string }>(jobs: readonly T[], progress: readonly { runId: string; at: string }[]): (T & { lastOutputAt?: string })[] {
  return jobs.map((job) => {
    if (job.state !== 'running') return job;
    const match = progress.find((entry) => eventIdOf(entry.runId) === job.key);
    return match === undefined ? job : { ...job, lastOutputAt: match.at };
  });
}

/**
 * Each job gets the trail of its newest run (runs come newest first), so a ticket card can show its steps, its try
 * count and the fault that stopped it. A job with no run in the recent list gets none.
 */
export function withTrail<T extends { key: string }>(jobs: readonly T[], runs: readonly RunSummary[], getRun: (runId: string) => { events: RunEvent[] } | undefined): (T & { trail?: RunTrail })[] {
  return jobs.map((job) => {
    const run = runs.find((candidate) => eventIdOf(candidate.runId) === job.key);
    const events = run === undefined ? undefined : getRun(run.runId)?.events;
    return events === undefined || run === undefined ? job : { ...job, trail: runTrail(run.runId, events) };
  });
}

export function formatSseFrame(event: RunEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function parseLimit(value: unknown): number | undefined {
  if (value === undefined) return DEFAULT_RUN_LIMIT;
  if (typeof value !== 'string' || !/^\d{1,4}$/.test(value)) return undefined;
  const limit = Number(value);
  return limit >= 1 && limit <= MAX_RUN_LIMIT ? limit : undefined;
}

/**
 * GET-only routes over the event log. The token is sent as `Authorization: Bearer`, never in the query string,
 * so it stays out of access logs; the logger already redacts the Authorization header.
 */
export function createEventsRouter(options: EventsRouterOptions): express.Router {
  const router = express.Router();
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxClients = options.maxClients ?? 20;
  let clients = 0;

  router.use(['/events', '/runs', '/jobs', '/scans', '/metrics'], requireReadToken(options.readToken));

  router.get('/runs', (req, res) => {
    const limit = parseLimit(req.query.limit);
    if (limit === undefined) {
      res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_RUN_LIMIT}` });
      return;
    }
    res.json({ runs: options.reader.listRuns(limit) });
  });

  router.get('/jobs', (req, res) => {
    const limit = parseLimit(req.query.limit);
    if (limit === undefined) {
      res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_RUN_LIMIT}` });
      return;
    }
    const stateParam = req.query.state;
    const state = JOB_STATES.find((candidate) => candidate === stateParam);
    if (stateParam !== undefined && state === undefined) {
      res.status(400).json({ error: `state must be one of: ${JOB_STATES.join(', ')}` });
      return;
    }
    const pausedBy = options.queuePausedBy?.() ?? null;
    if (options.jobs === undefined) {
      res.json({ enabled: false, pausedBy, counts: {}, jobs: [] });
      return;
    }
    const listing = options.jobs.list({ ...(state === undefined ? {} : { state }), limit });
    const trailed = withTrail(listing.jobs.map((job) => ({ ...job, delivered: isDeliveredJob(job), ...(isAwaitingReviewJob(job) ? { awaitingReview: true } : {}), ...(isPlanInProgressJob(job) ? { planInProgress: true } : {}) })), options.reader.listRuns(MAX_RUN_LIMIT), (runId) => options.reader.getRun(runId));
    res.json({ enabled: true, pausedBy, ...listing, jobs: withLastOutput(trailed, options.liveProgress?.() ?? []) });
  });

  router.get('/scans', (req, res) => {
    const limit = parseLimit(req.query.limit);
    if (limit === undefined) {
      res.status(400).json({ error: `limit must be a whole number from 1 to ${MAX_RUN_LIMIT}` });
      return;
    }
    if (options.scans === undefined) {
      res.json({ enabled: false, runs: [] });
      return;
    }
    res.json({ enabled: true, runs: options.scans.recent(limit) });
  });

  router.get('/metrics/summary', (req, res) => {
    const days = parseDays(req.query.days);
    if (days === undefined) {
      res.status(400).json({ error: `days must be a whole number from 1 to ${MAX_METRIC_DAYS}` });
      return;
    }
    const to = options.now?.() ?? new Date();
    const from = new Date(to.getTime() - days * DAY_MS);
    const [fromIso, toIso] = [from.toISOString(), to.toISOString()];
    const sources = options.metrics ?? {};
    const events = sources.runEvents?.runsTouchedBetween(fromIso, toIso, MAX_METRIC_EVENTS + 1) ?? [];
    const costs = sources.costs?.since(days, to).filter((row) => row.finishedAt >= fromIso && row.finishedAt <= toIso);
    res.json(summariseMetrics({ from, to, days, jobs: sources.jobs?.createdBetween(fromIso, toIso), events: events.slice(-MAX_METRIC_EVENTS), eventsTruncated: events.length > MAX_METRIC_EVENTS, costs, retention: sources.retention, gatesAnswered: sources.gates?.answeredBetween(fromIso, toIso), steers: sources.steers?.steersBetween(fromIso, toIso) }));
  });

  router.get('/runs/:id', (req, res) => {
    const runId = req.params.id;
    if (!RUN_ID_PATTERN.test(runId)) {
      res.status(400).json({ error: 'run id is invalid' });
      return;
    }
    const run = options.reader.getRun(runId);
    if (!run) {
      res.status(404).json({ error: 'run not found' });
      return;
    }
    res.json(run);
  });

  router.get('/events', (req: Request, res: Response) => {
    const lastEventId = req.headers['last-event-id'];
    if (lastEventId !== undefined && (typeof lastEventId !== 'string' || !LAST_EVENT_ID.test(lastEventId.trim()))) {
      res.status(400).json({ error: 'Last-Event-ID must be a whole number' });
      return;
    }
    if (clients >= maxClients) {
      res.status(503).json({ error: 'too many event stream clients' });
      return;
    }
    clients += 1;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write('retry: 5000\n\n');

    /** Replay and subscribe run in one synchronous block, and emit is synchronous, so no event can fall between them. */
    let replayedUpTo = 0;
    if (lastEventId !== undefined) {
      replayedUpTo = Number(lastEventId);
      for (let batch = options.reader.since(replayedUpTo, REPLAY_BATCH); batch.length > 0; batch = options.reader.since(replayedUpTo, REPLAY_BATCH)) {
        for (const event of batch) res.write(formatSseFrame(event));
        replayedUpTo = batch[batch.length - 1]?.seq ?? replayedUpTo;
      }
    }
    const unsubscribe = options.reader.subscribe((event) => {
      if (event.seq > replayedUpTo) res.write(formatSseFrame(event));
    });
    const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), heartbeatMs);
    heartbeat.unref();

    req.on('close', () => {
      clearInterval(heartbeat);
      unsubscribe();
      clients -= 1;
      options.logger.debug('event stream client disconnected');
    });
  });

  return router;
}
