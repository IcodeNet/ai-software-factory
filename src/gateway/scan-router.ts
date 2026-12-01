import express from 'express';
import { secretsMatch } from '../lib/secret-compare';
import type { LabelledWorkEvent } from '../ports/source';
import { riskScanEvent } from '../workflows/risk-capture';
import type { EnqueueResult } from './job-queue';

export interface ScanRouterOptions {
  /** Unset mounts nothing: a scan reads project data and opens a review, so it needs the gate token. */
  token: string | undefined;
  projects: readonly string[];
  submitEvent: (event: LabelledWorkEvent) => EnqueueResult;
  now?: () => Date;
}

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/** `POST /risk/scans` with `{ project, from, to }` queues one risk scan for a project on the allow-list. */
export function createScanRouter(options: ScanRouterOptions): express.Router {
  const router = express.Router();
  const expected = options.token;
  if (expected === undefined) return router;
  const now = options.now ?? (() => new Date());

  router.post('/risk/scans', express.json({ limit: '4kb' }), (req, res) => {
    const given = /^Bearer\s+(\S+)$/i.exec((req.headers.authorization ?? '').trim())?.[1] ?? '';
    if (!secretsMatch(given, expected)) {
      res.status(401).json({ error: 'invalid or missing gate token' });
      return;
    }
    const body = req.body as { project?: unknown; from?: unknown; to?: unknown };
    const project = typeof body.project === 'string' ? body.project : '';
    if (!options.projects.includes(project)) {
      res.status(400).json({ error: 'project is not on the RISK_PROJECTS allow-list' });
      return;
    }
    if (!isIsoTime(body.from) || !isIsoTime(body.to)) {
      res.status(400).json({ error: 'from and to must be ISO-8601 times' });
      return;
    }
    const event = riskScanEvent({ project, from: new Date(body.from).toISOString(), to: new Date(body.to).toISOString() }, now().toISOString());
    const result = options.submitEvent(event);
    res.status(result === 'closed' ? 503 : 202).json({ status: result === 'accepted' ? 'queued' : result, scanId: event.id });
  });
  return router;
}
