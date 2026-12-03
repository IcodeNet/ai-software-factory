import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteRunCostStore, type RunCostRow } from './sqlite-run-cost-store';

const ROW: RunCostRow = { runId: 'ticket-to-pr:T-1:abcd', workflow: 'ticket-to-pr', finishedAt: '2026-10-22T10:00:00.000Z', status: 'estimated', currency: 'XTS', amount: 0.5, input: 100, output: 20, calls: 3, estimatedCalls: 1, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 };

function tempDb(): string {
  return path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'run-costs-')), 'factory.db');
}

describe('SqliteRunCostStore', () => {
  it('should return the stored totals when a run is recorded', () => {
    const store = new SqliteRunCostStore(':memory:');

    store.record(ROW);

    expect(store.latest(5)).toEqual([ROW]);
  });

  it('should list newest first and stop at the limit when several runs are stored', () => {
    const store = new SqliteRunCostStore(':memory:');
    store.record({ ...ROW, runId: 'old', finishedAt: '2026-10-20T00:00:00.000Z' });
    store.record({ ...ROW, runId: 'new', finishedAt: '2026-10-22T00:00:00.000Z' });
    store.record({ ...ROW, runId: 'mid', finishedAt: '2026-10-21T00:00:00.000Z' });

    expect(store.latest(2).map((row) => row.runId)).toEqual(['new', 'mid']);
  });

  it('should add the missing columns and keep old rows when the file has the first table version', () => {
    const file = tempDb();
    const old = new Database(file);
    old.exec("CREATE TABLE run_costs (run_id TEXT PRIMARY KEY, workflow TEXT NOT NULL, finished_at TEXT NOT NULL); INSERT INTO run_costs VALUES ('legacy', 'ticket-to-pr', '2026-01-01T00:00:00.000Z')");
    old.close();

    const store = new SqliteRunCostStore(file);

    expect(store.latest(5)).toEqual([{ runId: 'legacy', workflow: 'ticket-to-pr', finishedAt: '2026-01-01T00:00:00.000Z', status: 'unknown', currency: '', amount: 0, input: 0, output: 0, calls: 0, estimatedCalls: 0, unpricedCalls: 0, agentAmount: 0, agentCalls: 0, cachedInput: 0, agentInput: 0 }]);
  });

  it('should leave the other tables alone when opened on a shared file', () => {
    const file = tempDb();
    const other = new Database(file);
    other.exec("CREATE TABLE episodes (id TEXT PRIMARY KEY); INSERT INTO episodes VALUES ('e1')");
    other.close();

    new SqliteRunCostStore(file).close();

    expect(new Database(file, { readonly: true }).prepare('SELECT count(*) AS n FROM episodes').get()).toEqual({ n: 1 });
  });

  it('should return no rows when a read-only report opens a file without the table', () => {
    const file = tempDb();
    new Database(file).close();

    expect(new SqliteRunCostStore(file, { readonly: true }).latest(5)).toEqual([]);
  });
});

describe('SqliteRunCostStore.since', () => {
  it('should return no rows when the table does not exist yet', () => {
    const file = tempDb();
    new Database(file).close();

    expect(new SqliteRunCostStore(file, { readonly: true }).since(30)).toEqual([]);
  });

  it('should return a row finished within the window, oldest first', () => {
    const store = new SqliteRunCostStore(':memory:');
    const recent = { ...ROW, runId: 'recent', finishedAt: new Date().toISOString() };
    store.record(ROW);
    store.record(recent);

    expect(store.since(1)).toEqual([recent]);
  });

  it('should exclude a row finished before the window', () => {
    const store = new SqliteRunCostStore(':memory:');
    store.record({ ...ROW, finishedAt: '2020-01-01T00:00:00.000Z' });

    expect(store.since(30)).toEqual([]);
  });

  it('should count the window back from the given clock when one is passed', () => {
    const store = new SqliteRunCostStore(':memory:');
    store.record({ ...ROW, finishedAt: '2020-01-01T00:00:00.000Z' });

    expect(store.since(30, new Date('2020-01-15T00:00:00.000Z')).map((row) => row.finishedAt)).toEqual(['2020-01-01T00:00:00.000Z']);
  });
});
