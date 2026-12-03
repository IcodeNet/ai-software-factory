import type { NextFunction, Request, RequestHandler, Response } from 'express';
import express from 'express';
import { secretsMatch } from '../lib/secret-compare';
import type { Logger } from '../logging/logger';
import { JOB_STATES, type JobListing, type JobState } from '../ledger/job-ledger';
import type { ScanRunRecord } from '../scan/schedule';
import { RUN_ID_PATTERN, type RunEvent, type RunEventReader, type RunSummary } from '../ports/run-event';
import { runTrail, type RunTrail } from './run-trail';

/** What the `/jobs` route needs from the job ledger; absent when the ledger is off. */
export interface JobListReader {
  list: (options: { state?: JobState; limit: number }) => JobListing;
}

/** What the `/scans` route needs from the scan store; absent when scans are off. */
export interface ScanListReader {
  recent: (limit: number) => ScanRunRecord[];
}

export interface EventsRouterOptions {
  reader: RunEventReader;
  jobs?: JobListReader | undefined;
  scans?: ScanListReader | undefined;
  /** Who paused the job queue, if anyone; shown on `/jobs` so every screen can say work is held. */
  queuePausedBy?: () => string | undefined;
  /** Last progress time of each live run, so a running job can show how long its agent has been silent. */
  liveProgress?: () => readonly { runId: string; at: string }[];
  readToken: string;
  logger: Logger;
  heartbeatMs?: number;
  maxClients?: number;
}

const REPLAY_BATCH = 500;
const DEFAULT_RUN_LIMIT = 50;
const MAX_RUN_LIMIT = 200;
const LAST_EVENT_ID = /^\d{1,15}$/;


function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

/** The read-token check shared by every read-only route (`/events`, `/runs`, `/jobs`, `/scans`, `/cost`); answers 401 on a missing or wrong bearer token. */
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

/** The event id inside a run id `<workflow>:<event id>:<suffix>`. */
function eventIdOf(runId: string): string {
  return runId.split(':').slice(1, -1).join(':');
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

  router.use(['/events', '/runs', '/jobs', '/scans'], requireReadToken(options.readToken));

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
    const trailed = withTrail(listing.jobs, options.reader.listRuns(MAX_RUN_LIMIT), (runId) => options.reader.getRun(runId));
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
