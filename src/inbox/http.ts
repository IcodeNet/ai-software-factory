import express, { type Router } from 'express';
import { requireReadToken } from '../events/http';
import type { JobSummary } from '../ledger/job-ledger';
import type { Gate } from '../ports/gate';
import type { ResumePoint } from '../gate/types';
import { buildInbox, countByKind, type PendingGate } from './inbox';

/** The most held jobs read at once; the ledger's own route caps a page at the same number. */
export const MAX_HELD_JOBS = 200;

export interface InboxSources {
  gates: { listPending: () => Promise<Gate[]>; resumePoint: (gateId: string) => Promise<ResumePoint | undefined> };
  /** Absent when JOB_LEDGER_ENABLED is off; quarantined and held runs then cannot be listed. */
  jobs?: { latestHeld: (limit: number) => { total: number; jobs: JobSummary[] } } | undefined;
}

/** A resume point that cannot be read only costs the item its work title; the gate is still listed. */
async function workTitleOf(gates: InboxSources['gates'], gateId: string): Promise<string | undefined> {
  try {
    return (await gates.resumePoint(gateId))?.event.title;
  } catch {
    return undefined;
  }
}

async function pendingGates(gates: InboxSources['gates']): Promise<PendingGate[]> {
  const pending = await gates.listPending();
  return Promise.all(pending.map(async (gate) => ({ gate, workTitle: await workTitleOf(gates, gate.id) })));
}

/**
 * Read-only: one list of everything waiting on a person, derived from the gate store and the job ledger. Acting on an
 * item still goes through its own route, so this needs only the read token. Mount it through `inboxRouters`.
 */
export function inboxRouter(sources: InboxSources, readToken: string): Router {
  const router = express.Router();
  router.use('/inbox', requireReadToken(readToken));
  router.get('/inbox', async (_req, res, next) => {
    try {
      const listing = sources.jobs?.latestHeld(MAX_HELD_JOBS);
      const items = buildInbox({ gates: await pendingGates(sources.gates), heldJobs: listing?.jobs ?? [] });
      const notes: string[] = [];
      if (listing === undefined) notes.push('The job ledger is off, so stopped and held runs are not listed; only gates are. Turn on JOB_LEDGER_ENABLED to list them.');
      else if (listing.total > MAX_HELD_JOBS) notes.push(`Only the newest ${MAX_HELD_JOBS} of ${listing.total} held runs are listed.`);
      res.json({ items, counts: countByKind(items), notes });
    } catch (error) {
      next(error);
    }
  });
  return router;
}

/** No read token means no route, so `/inbox` answers 404 like `/jobs` does when EVENTS_READ_TOKEN is unset. */
export function inboxRouters(sources: InboxSources, readToken: string | undefined): Router[] {
  return readToken === undefined ? [] : [inboxRouter(sources, readToken)];
}
