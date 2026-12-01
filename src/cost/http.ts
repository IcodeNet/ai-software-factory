import express, { type Router } from 'express';
import { z } from 'zod';
import type { SpendStatus } from './limit';
import type { SqliteRunCostStore } from './sqlite-run-cost-store';
import { summariseCosts, type SummaryPeriod } from './summary';

const QUERY = z.object({ period: z.enum(['day', 'week', 'month']).default('day'), days: z.coerce.number().int().min(1).max(366).default(90) });

/** Read-only cost reporting for the UI dashboard. Mounted the same way as the other optional routers (see extraRouters in src/gateway/app.ts). */
export function costRouter(store: Pick<SqliteRunCostStore, 'since'> & { spend(): SpendStatus | undefined }): Router {
  const router = express.Router();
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
