import express, { type Router } from 'express';
import { z } from 'zod';
import { requireReadToken } from '../events/http';
import type { SpendStatus } from './limit';
import type { SqliteRunCostStore } from './sqlite-run-cost-store';
import { summariseCosts, type SummaryPeriod } from './summary';

const QUERY = z.object({ period: z.enum(['day', 'week', 'month']).default('day'), days: z.coerce.number().int().min(1).max(366).default(90) });

/**
 * Read-only cost reporting for the UI dashboard. Spend, token counts and the limit state are behind the same read
 * token as `/jobs`, because the gateway listens on every interface. Mount it through `costRouters`.
 */
export function costRouter(store: Pick<SqliteRunCostStore, 'since'> & { spend(): SpendStatus | undefined }, readToken: string): Router {
  const router = express.Router();
  router.use('/cost', requireReadToken(readToken));
  router.get('/cost/summary', (req, res) => {
    const parsed = QUERY.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: 'period must be day, week or month; days must be 1 to 366' });
      return;
    }
    const { period, days } = parsed.data;
    const buckets = summariseCosts(store.since(days), period as SummaryPeriod);
    const limit = store.spend();
    res.json({ period, days, buckets, ...(limit === undefined ? {} : { limit }) });
  });
  return router;
}

/** No read token means no cost route at all, so `/cost/summary` answers 404 like `/jobs` does when EVENTS_READ_TOKEN is unset. */
export function costRouters(store: Parameters<typeof costRouter>[0], readToken: string | undefined): Router[] {
  return readToken === undefined ? [] : [costRouter(store, readToken)];
}
