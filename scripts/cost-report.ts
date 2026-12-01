/**
 * Prints the stored cost of the last N workflow runs: `npm run cost:report -- --last 5`.
 * Reads SQLITE_DB_PATH read-only, so it is safe to run next to a live gateway.
 */
import 'dotenv/config';
import fs from 'node:fs';
import { formatCostReport, parseReportLimit } from '../src/cost/report';
import { SqliteRunCostStore } from '../src/cost/sqlite-run-cost-store';

function main(): void {
  const dbPath = process.env.SQLITE_DB_PATH || './data/factory-memory.db';
  if (!fs.existsSync(dbPath)) {
    console.log(`no database at ${dbPath}; nothing to report`);
    return;
  }
  const store = new SqliteRunCostStore(dbPath, { readonly: true });
  try {
    console.log(formatCostReport(store.latest(parseReportLimit(process.argv.slice(2)))));
  } finally {
    store.close();
  }
}

main();
