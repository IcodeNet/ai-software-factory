import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import type { SpendStatus } from './limit';
import type { RunCostRow } from './sqlite-run-cost-store';
import { costRouter } from './http';

function makeApp(since: (days: number) => RunCostRow[], spend: () => SpendStatus | undefined = () => undefined) {
  const app = express();
  app.use(costRouter({ since, spend }));
  return app;
}

const ROW = { runId: 'r1', workflow: 'ticket-to-pr', finishedAt: '2026-10-26T10:00:00.000Z', status: 'actual' as const, currency: 'USD', amount: 1.5, input: 100, output: 50, calls: 2, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 };

describe('costRouter', () => {
  it('should default to the day period and 90 days when no query is given', async () => {
    const since = (days: number) => (days === 90 ? [ROW] : []);

    const response = await request(makeApp(since)).get('/cost/summary');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ period: 'day', days: 90 });
    expect(response.body.buckets).toHaveLength(1);
  });

  it('should use the period and days given in the query', async () => {
    const since = (days: number) => (days === 30 ? [ROW] : []);

    const response = await request(makeApp(since)).get('/cost/summary?period=month&days=30');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ period: 'month', days: 30 });
  });

  it('should reject a period that is not day, week or month', async () => {
    const response = await request(makeApp(() => [])).get('/cost/summary?period=year');

    expect(response.status).toBe(400);
  });

  it('should return an empty bucket list when there is no cost history yet', async () => {
    const response = await request(makeApp(() => [])).get('/cost/summary');

    expect(response.body.buckets).toEqual([]);
  });

  it('should include the spending limit when one is set', async () => {
    const limit: SpendStatus = { spent: 4, limit: 10, currency: 'USD', period: 'month', since: '2026-10-01T00:00:00.000Z', reached: false };

    const response = await request(makeApp(() => [], () => limit)).get('/cost/summary');

    expect(response.body.limit).toEqual(limit);
  });

  it('should leave the limit out when none is set', async () => {
    const response = await request(makeApp(() => [])).get('/cost/summary');

    expect(response.body).not.toHaveProperty('limit');
  });
});
