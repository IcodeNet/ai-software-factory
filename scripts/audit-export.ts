/**
 * Writes the human-gate audit log as JSON or CSV. Reads SQLITE_DB_PATH (default ./data/factory-memory.db), opens
 * the file without writing to the log, and prints to stdout unless --out is given.
 *
 *   npx tsx scripts/audit-export.ts --format csv --out audit.csv
 *   npx tsx scripts/audit-export.ts --gate defect-responder:DEF-1:abcd1234
 */
import 'dotenv/config';
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { formatAudit, type AuditFormat } from '../src/gate/audit-export';
import { SqliteGateStore } from '../src/gate/sqlite-gate-store';

function parseFormat(value: string | undefined): AuditFormat {
  if (value === undefined || value === 'json' || value === 'csv') return value ?? 'json';
  throw new Error(`--format must be json or csv, got ${value}`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { format: { type: 'string' }, out: { type: 'string' }, gate: { type: 'string' }, db: { type: 'string' } } });
  const format = parseFormat(values.format);
  const dbPath = values.db ?? process.env.SQLITE_DB_PATH ?? './data/factory-memory.db';
  if (!fs.existsSync(dbPath)) throw new Error(`database ${dbPath} does not exist`);
  const store = new SqliteGateStore(dbPath, { journalMode: process.env.SQLITE_JOURNAL_MODE === 'DELETE' ? 'DELETE' : 'WAL' });
  try {
    const entries = values.gate ? await store.audit(values.gate) : await store.auditLog();
    const text = formatAudit(entries, format);
    if (values.out) {
      fs.writeFileSync(values.out, text, { mode: 0o600 });
      console.error(`wrote ${entries.length} audit entries to ${values.out}`);
    } else {
      process.stdout.write(text);
    }
  } finally {
    store.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
