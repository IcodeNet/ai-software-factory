import express, { type Request } from 'express';
import { z } from 'zod';
import { secretsMatch } from '../lib/secret-compare';
import { APPROVER_HEADER } from '../gate/http';
import type { Logger } from '../logging/logger';
import { RUN_ID_PATTERN } from '../ports/run-event';
import { redactText } from '../events/redact';
import { STEERING_CHARS, STOP_MODES, type RunRegistry } from '../workflows/run-registry';

/** The part of the job queue a person may pause; absent mounts no queue routes. */
export interface PausableQueue {
  pause(who: string): void;
  resume(): void;
  readonly paused: string | undefined;
  readonly size: number;
}

export interface StopRouterOptions {
  registry: RunRegistry;
  queue?: PausableQueue;
  /** Keeps each accepted steering note (who and how long, not the text) for the metrics summary; absent when the job ledger is off. */
  steers?: { recordSteer: (runId: string, who: string, noteChars: number) => void } | undefined;
  /** Unset mounts nothing, so no run can be stopped over HTTP. */
  token: string | undefined;
  logger: Logger;
}

const APPROVER_ID = /^[A-Za-z0-9._-]{1,64}$/;
const bodySchema = z.object({ mode: z.enum(STOP_MODES) }).strict();
const steerSchema = z.object({ note: z.string().trim().min(1).max(STEERING_CHARS) }).strict();

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  return typeof header === 'string' ? /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1] : undefined;
}

/**
 * `POST /control/runs/:id/steer` with `{ "note": "..." }` queues a masked note for the run's next repair prompt.
 * `POST /control/runs/:id/stop` with `{ "mode": "drain" | "force" }`. It uses the gate token and the approver
 * header, so a stop is attributed to a handle. `drain` ends the run before its next attempt; `force` also
 * abandons the attempt that is running now. The run's closing event records who stopped it.
 */
export function createStopRouter(options: StopRouterOptions): express.Router {
  const router = express.Router();
  const expected = options.token;
  if (expected === undefined) return router;

  router.post('/control/runs/:id/stop', express.json({ limit: '1kb' }), (req, res) => {
    const caller = checkCaller(req, res, expected);
    if (caller === undefined) return;
    const { who, runId } = caller;
    const body = bodySchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: `body must be {"mode":"${STOP_MODES.join('"|"')}"}` });
      return;
    }
    const answer = options.registry.stop(runId, { mode: body.data.mode, who });
    options.logger.warn({ runId, mode: body.data.mode, who, answer }, 'stop requested for a run');
    if (answer === 'unknown_run') {
      res.status(404).json({ error: 'no live run with that id (it may have ended, or the gateway restarted)' });
      return;
    }
    res.status(202).json({ status: answer, runId, mode: body.data.mode });
  });

  router.post('/control/runs/:id/steer', express.json({ limit: '4kb' }), (req, res) => {
    const caller = checkCaller(req, res, expected);
    if (caller === undefined) return;
    const body = steerSchema.safeParse(req.body);
    if (!body.success) {
      res.status(400).json({ error: `body must be {"note":"<1 to ${STEERING_CHARS} characters>"}` });
      return;
    }
    const answer = options.registry.steer(caller.runId, { who: caller.who, text: redactText(body.data.note) });
    options.logger.info({ runId: caller.runId, who: caller.who, answer }, 'steering note for a run');
    if (answer === 'unknown_run') {
      res.status(404).json({ error: 'no live run with that id (it may have ended, or the gateway restarted)' });
      return;
    }
    if (answer === 'too_many') {
      res.status(429).json({ error: 'this run already has the most notes waiting; wait for its next repair' });
      return;
    }
    recordSteer(options, caller.runId, caller.who, body.data.note.length);
    res.status(202).json({ status: answer, runId: caller.runId });
  });

  const queue = options.queue;
  if (queue !== undefined) {
    router.post('/control/queue/pause', (req, res) => {
      const who = checkApprover(req, res, expected);
      if (who === undefined) return;
      queue.pause(who);
      options.logger.warn({ who, pausedBy: queue.paused, waiting: queue.size }, 'queue paused');
      res.json({ paused: queue.paused, waiting: queue.size });
    });
    router.post('/control/queue/resume', (req, res) => {
      const who = checkApprover(req, res, expected);
      if (who === undefined) return;
      queue.resume();
      options.logger.warn({ who, waiting: queue.size }, 'queue resumed');
      res.json({ paused: null, waiting: queue.size });
    });
  }

  return router;
}

/** A failed write must not undo a note the run already holds, so it is logged and the steer still succeeds. */
function recordSteer(options: StopRouterOptions, runId: string, who: string, noteChars: number): void {
  try {
    options.steers?.recordSteer(runId, who, noteChars);
  } catch (error: unknown) {
    options.logger.warn({ runId, reason: error instanceof Error ? error.message : 'unknown' }, 'could not store a steering note for the metrics');
  }
}

/** The gate token and a plain approver handle; answers the request itself when one is wrong. */
function checkApprover(req: Request, res: express.Response, expected: string): string | undefined {
  const presented = bearerToken(req);
  if (presented === undefined || !secretsMatch(presented, expected)) {
    res.status(401).json({ error: 'invalid or missing gate token' });
    return undefined;
  }
  const handle = req.headers[APPROVER_HEADER];
  if (typeof handle !== 'string' || !APPROVER_ID.test(handle.trim())) {
    res.status(400).json({ error: `${APPROVER_HEADER} header must be a plain handle` });
    return undefined;
  }
  return handle.trim();
}

/** The gate token, a plain approver handle and a valid run id; answers the request itself when one is wrong. */
function checkCaller(req: Request, res: express.Response, expected: string): { who: string; runId: string } | undefined {
  const who = checkApprover(req, res, expected);
  if (who === undefined) return undefined;
  const raw: unknown = req.params.id;
  const runId = typeof raw === 'string' ? raw : '';
  if (!RUN_ID_PATTERN.test(runId)) {
    res.status(400).json({ error: 'run id is invalid' });
    return undefined;
  }
  return { who, runId };
}
