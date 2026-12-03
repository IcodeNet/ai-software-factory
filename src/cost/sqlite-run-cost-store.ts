import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { tableExists } from '../lib/sqlite-table';
import type { JournalMode } from '../memory/sqlite-store';
import type { CostStatus, RunCost } from './recorder';

/** Additive only: later versions add nullable columns through `COLUMNS`, never rename or drop, so old files keep opening. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS run_costs (
    run_id TEXT PRIMARY KEY,
    workflow TEXT NOT NULL,
    finished_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS run_costs_finished_at ON run_costs (finished_at);
`;

/** Columns added after the first version. Each is nullable, so `ALTER TABLE ... ADD COLUMN` is safe on a live file. */
const COLUMNS: ReadonlyArray<[name: string, type: string]> = [
  ['status', 'TEXT'],
  ['currency', 'TEXT'],
  ['amount', 'REAL'],
  ['input_tokens', 'INTEGER'],
  ['output_tokens', 'INTEGER'],
  ['calls', 'INTEGER'],
  ['estimated_calls', 'INTEGER'],
  ['unpriced_calls', 'INTEGER'],
  ['agent_amount', 'REAL'],
  ['agent_calls', 'INTEGER'],
  ['cached_input', 'INTEGER'],
  ['agent_input', 'INTEGER'],
];

export interface RunCostRow extends RunCost {
  runId: string;
  workflow: string;
  finishedAt: string;
}

interface DbRow {
  run_id: string;
  workflow: string;
  finished_at: string;
  status: CostStatus | null;
  currency: string | null;
  amount: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  calls: number | null;
  estimated_calls: number | null;
  unpriced_calls: number | null;
  agent_amount: number | null;
  agent_calls: number | null;
  cached_input: number | null;
  agent_input: number | null;
}

export interface RunCostStoreOptions {
  journalMode?: JournalMode;
  readonly?: boolean;
}

export class SqliteRunCostStore {
  private readonly db: Database.Database;

  constructor(dbPath: string, options: RunCostStoreOptions = {}) {
    if (dbPath !== ':memory:' && !options.readonly) fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath, { readonly: options.readonly ?? false });
    this.db.pragma('busy_timeout = 5000');
    if (options.readonly) return;
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.exec(SCHEMA);
    this.addMissingColumns();
  }

  private addMissingColumns(): void {
    const present = new Set(this.db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('run_costs')").all().map((column) => column.name));
    for (const [name, type] of COLUMNS) {
      if (!present.has(name)) this.db.exec(`ALTER TABLE run_costs ADD COLUMN ${name} ${type}`);
    }
  }

  record(row: RunCostRow): void {
    this.db
      .prepare(
        `INSERT INTO run_costs (run_id, workflow, finished_at, status, currency, amount, input_tokens, output_tokens, calls, estimated_calls, unpriced_calls, agent_amount, agent_calls, cached_input, agent_input)
         VALUES (@runId, @workflow, @finishedAt, @status, @currency, @amount, @input, @output, @calls, @estimatedCalls, @unpricedCalls, @agentAmount, @agentCalls, @cachedInput, @agentInput)
         ON CONFLICT(run_id) DO UPDATE SET
           finished_at = excluded.finished_at, status = excluded.status, currency = excluded.currency, amount = excluded.amount,
           input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, calls = excluded.calls,
           estimated_calls = excluded.estimated_calls, unpriced_calls = excluded.unpriced_calls,
           agent_amount = excluded.agent_amount, agent_calls = excluded.agent_calls, cached_input = excluded.cached_input, agent_input = excluded.agent_input`,
      )
      .run(row);
  }

  /** Newest first. Returns [] when the table does not exist yet, so a report on a fresh file is not an error. */
  latest(limit: number): RunCostRow[] {
    if (!tableExists(this.db, 'run_costs')) return [];
    return this.db
      .prepare<[number], DbRow>('SELECT * FROM run_costs ORDER BY finished_at DESC, rowid DESC LIMIT ?')
      .all(limit)
      .map(toRunCostRow);
  }

  /** Every run finished in the last `days` days, oldest first: the shape a day/week/month chart needs. [] on a fresh file. */
  since(days: number, now: Date = new Date()): RunCostRow[] {
    if (!tableExists(this.db, 'run_costs')) return [];
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    return this.db
      .prepare<[string], DbRow>('SELECT * FROM run_costs WHERE finished_at >= ? ORDER BY finished_at ASC, rowid ASC')
      .all(cutoff)
      .map(toRunCostRow);
  }

  close(): void {
    this.db.close();
  }
}

function toRunCostRow(row: DbRow): RunCostRow {
  return {
    runId: row.run_id,
    workflow: row.workflow,
    finishedAt: row.finished_at,
    status: row.status ?? 'unknown',
    currency: row.currency ?? '',
    amount: row.amount ?? 0,
    input: row.input_tokens ?? 0,
    output: row.output_tokens ?? 0,
    calls: row.calls ?? 0,
    estimatedCalls: row.estimated_calls ?? 0,
    unpricedCalls: row.unpriced_calls ?? 0,
    agentAmount: row.agent_amount ?? 0,
    agentCalls: row.agent_calls ?? 0,
    cachedInput: row.cached_input ?? 0,
    agentInput: row.agent_input ?? 0,
  };
}
