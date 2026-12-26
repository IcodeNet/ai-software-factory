import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteRunCostStore } from '../cost/sqlite-run-cost-store';
import { SqliteDedupeStore } from '../dedupe/sqlite-dedupe';
import { SqliteEventLog } from '../events/sqlite-event-log';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { SqliteDeliveryIdStore } from '../ledger/delivery-ids';
import { SqliteInstructionLoadStore } from '../improve/instruction-loads';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { SQLiteMemoryStore } from '../memory/sqlite-store';
import { Fts5Retriever } from '../retrieval/fts5-retriever';
import { RiskSignalStore } from '../risk/signal-store';

/** Text written through a shared redactor: the file that writes the column and the call it makes. */
interface Redacted {
  writer: string;
  call: string;
}

/** Text that never holds anything a sender or a run wrote freely: ids, enums, timestamps, hashes. */
interface Safe {
  safe: string;
}

/**
 * Every TEXT column the gateway's stores create in SQLITE_DB_PATH. A new column fails the first test until it is
 * listed here, either with its redaction call site or with the reason it needs none.
 */
const TEXT_COLUMNS: Record<string, Redacted | Safe> = {
  'aeep_close_claim.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_close_claim.state': { safe: 'fixed vocabulary from code' },
  'aeep_effect.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_effect.end_reason': { safe: 'fixed vocabulary from code' },
  'aeep_effect.job_id': { safe: 'generated id' },
  'aeep_effect.task_hash': { safe: 'hash of task identity, never raw task ID' },
  'aeep_fence.task_hash': { safe: 'hash of task identity, never raw task ID' },
  'aeep_revocation_nonce.nonce_hash': { safe: 'sha256 of the nonce, never the nonce' },
  'aeep_repair_close.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_repair_reclose.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_settlement.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_settlement.evidence': { safe: 'fixed vocabulary from code' },
  'aeep_settlement.operator': { safe: 'operator handle, checked against a letters, digits and ._- pattern' },
  'aeep_settlement.outcome': { safe: 'fixed vocabulary from code' },
  'aeep_settlement.reason': { writer: 'src/ledger/job-ledger.ts', call: 'redactGateText(reason' },
  'aeep_settlement_contradiction.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_hold_clearance.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'aeep_hold_clearance.operator': { safe: 'operator handle, checked against a letters, digits and ._- pattern' },
  'aeep_hold_clearance.reason': { writer: 'src/ledger/job-ledger.ts', call: 'redactGateText(reason' },
  'aeep_settlement_contradiction.source': { safe: 'fixed vocabulary from code' },
  'delivery_ids.first_seen_at': { safe: 'timestamp' },
  'delivery_ids.id_hash': { safe: 'sha256 of the delivery id, never the id' },
  'delivery_ids.body_hash': { safe: 'sha256 of the raw request body, never the body' },
  'episodes.category': { safe: 'fixed category from code' },
  'episodes.context_summary': { writer: 'src/memory/sqlite-store.ts', call: 'redactGateText(' },
  'episodes.created_at': { safe: 'timestamp' },
  'episodes.failure_reason': { writer: 'src/memory/sqlite-store.ts', call: 'redactGateText(' },
  'episodes.id': { safe: 'generated id' },
  'episodes.last_used_at': { safe: 'timestamp' },
  'episodes.remedy': { writer: 'src/memory/sqlite-store.ts', call: 'redactGateText(' },
  'episodes.status': { safe: 'enum' },
  'episodes.trigger_signature': { writer: 'src/memory/sqlite-store.ts', call: 'redactGateText(' },
  'episodes_fts.context_summary': { safe: 'external-content index over episodes; holds what episodes holds' },
  'episodes_fts.failure_reason': { safe: 'external-content index over episodes; holds what episodes holds' },
  'episodes_fts.remedy': { safe: 'external-content index over episodes; holds what episodes holds' },
  'episodes_fts.trigger_signature': { safe: 'external-content index over episodes; holds what episodes holds' },
  'event_fingerprints.fingerprint': { writer: 'src/dedupe/sqlite-dedupe.ts', call: 'storedFingerprint(' },
  'event_fingerprints.first_event_id': { safe: 'event id, checked against an id pattern by the source' },
  'event_fingerprints.first_seen_at': { safe: 'timestamp' },
  'gate_audit.after_hash': { safe: 'hash' },
  'gate_audit.at': { safe: 'timestamp' },
  'gate_audit.before_hash': { safe: 'hash' },
  'gate_audit.decision': { safe: 'enum' },
  'gate_audit.gate_id': { safe: 'generated id' },
  'gate_audit.item_id': { safe: 'generated id' },
  'gate_audit.reason': { writer: 'src/gate/sqlite-gate-store.ts', call: 'redactGateText(' },
  'gate_audit.who': { safe: 'approver handle, checked against a plain-handle pattern' },
  'gate_items.decision': { safe: 'enum' },
  'gate_items.gate_id': { safe: 'generated id' },
  'gate_items.hash': { safe: 'hash' },
  'gate_items.id': { safe: 'generated id' },
  'gate_items.origin': { safe: 'enum' },
  'gate_items.payload': { writer: 'src/gate/sqlite-gate-store.ts', call: 'redactGatePayload(' },
  'gate_items.type': { safe: 'item type from workflow code' },
  'gates.confirmed_at': { safe: 'timestamp' },
  'gates.confirmed_by': { safe: 'approver handle, checked against a plain-handle pattern' },
  'gates.correlation_id': { safe: 'event id' },
  'gates.expires_at': { safe: 'timestamp' },
  'gates.id': { safe: 'generated id' },
  'gates.opened_at': { safe: 'timestamp' },
  'gates.policy': { safe: 'policy object from workflow code' },
  'gates.resume': { writer: 'src/gate/sqlite-gate-store.ts', call: 'redactGatePayload(' },
  'gates.resumed_at': { safe: 'timestamp' },
  'gates.state': { safe: 'enum' },
  'gates.step_id': { safe: 'step id from workflow code' },
  'gates.workflow_id': { safe: 'workflow id from code' },
  'instruction_loads.loaded_at': { safe: 'timestamp' },
  'instruction_loads.markers': { safe: 'JSON list of lesson ids from the fixed table and field=value pairs holding only booleans and numbers' },
  'instruction_loads.sha256': { safe: 'sha256 of the file bytes, never the text' },
  'instruction_loads.start_id': { safe: 'generated id' },
  'instruction_loads.target': { safe: 'persona: and a persona id, or factory.json' },
  'job_ledger.dispatch_key': { safe: 'validated hash of task identity and fence' },
  'job_ledger.dispatch_task_hash': { safe: 'hash of task identity, never raw task ID' },
  'job_ledger.dispatch_pr_attempt_hash': { safe: 'hash of exact one-shot dispatch/job/repository/commit tuple' },
  'job_ledger.dispatch_pr_identity_hash': { safe: 'hash of canonical repository and PR number' },
  'job_ledger.dispatch_pr_binding_hash': { safe: 'hash of exact dispatch/job/PR/commit tuple' },
  'job_ledger.dispatch_payload_hash': { safe: 'validated SHA-256 digest, never raw payload' },
  'job_ledger.created_at': { safe: 'timestamp' },
  'job_ledger.id': { safe: 'generated id' },
  'job_ledger.job_key': { safe: 'ticket or event id, checked against an id pattern' },
  'job_ledger.last_error': { writer: 'src/ledger/job-ledger.ts', call: 'redactJobError(' },
  'job_ledger.result': { writer: 'src/ledger/job-ledger.ts', call: 'redactJobError(' },
  'job_ledger.payload': { writer: 'src/ledger/job-ledger.ts', call: 'redactGatePayload(' },
  'job_ledger.source': { safe: 'source adapter id' },
  'job_ledger.state': { safe: 'enum' },
  'job_ledger.summary': { writer: 'src/ledger/job-ledger.ts', call: 'redactText(' },
  'job_ledger.updated_at': { safe: 'timestamp' },
  'steering_notes.created_at': { safe: 'timestamp' },
  'steering_notes.job_key': { safe: 'ticket or event id, taken from a run id checked against a pattern' },
  'steering_notes.run_id': { safe: 'run id, checked against a pattern' },
  'steering_notes.who': { safe: 'approver handle, checked against a plain-handle pattern' },
  'retrieval_chunks.body': { writer: 'src/retrieval/fts5-retriever.ts', call: 'redactGateText(' },
  'retrieval_chunks.end_line': { safe: 'number' },
  'retrieval_chunks.kind': { safe: 'enum' },
  'retrieval_chunks.path': { safe: 'repository file path' },
  'retrieval_chunks.start_line': { safe: 'number' },
  'retrieval_files.hash': { safe: 'hash' },
  'retrieval_files.indexed_at': { safe: 'timestamp' },
  'retrieval_files.kind': { safe: 'enum' },
  'retrieval_files.path': { safe: 'repository file path' },
  'risk_audit.action': { safe: 'enum' },
  'risk_audit.at': { safe: 'timestamp' },
  'risk_audit.correlation_id': { safe: 'event id' },
  'risk_audit.detail': { writer: 'src/risk/signal-store.ts', call: 'maskSignalText(' },
  'risk_audit.subject': { safe: 'signal, draft or ticket id' },
  'risk_audit.who': { safe: 'approver handle or system' },
  'risk_signals.collected_at': { safe: 'timestamp' },
  'risk_signals.correlation_id': { safe: 'event id' },
  'risk_signals.excerpt': { writer: 'src/risk/signal-store.ts', call: 'maskSignalText(' },
  'risk_signals.id': { safe: 'signal id' },
  'risk_signals.project': { safe: 'project name on the allow-list' },
  'risk_signals.source': { safe: 'source adapter id' },
  'risk_signals.title': { writer: 'src/risk/signal-store.ts', call: 'maskSignalText(' },
  'run_costs.currency': { safe: 'currency code from the pricing file' },
  'run_costs.finished_at': { safe: 'timestamp' },
  'run_costs.run_id': { safe: 'event id' },
  'run_costs.status': { safe: 'enum' },
  'run_costs.workflow': { safe: 'workflow id from code' },
  'run_events.id': { safe: 'generated id' },
  'run_events.outcome': { safe: 'enum' },
  'run_events.payload': { writer: 'src/events/sqlite-event-log.ts', call: 'redactPayload(' },
  'run_events.run_id': { safe: 'event id' },
  'run_events.step': { safe: 'step id from workflow code' },
  'run_events.timestamp': { safe: 'timestamp' },
  'run_events.type': { safe: 'enum' },
  'run_events.workflow': { safe: 'workflow id from code' },
};

/** FTS5 keeps its index in shadow tables named `<table>_data`, `_idx` and so on; they hold no plain text column of their own. */
const FTS_SHADOW = /_(data|idx|content|docsize|config)$/;

let dir: string;
let columns: string[];

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-redaction-'));
  const dbPath = path.join(dir, 'schema.db');
  const stores = [
    new SQLiteMemoryStore(dbPath),
    new SqliteEventLog(dbPath, makeMockLogger()),
    new SqliteGateStore(dbPath),
    new RiskSignalStore(dbPath),
    new Fts5Retriever(dbPath),
    new SqliteDedupeStore(dbPath, { windowMinutes: 1 }),
    new SqliteJobLedger(dbPath),
    new SqliteDeliveryIdStore(dbPath, { ttlMinutes: 1 }),
    new SqliteRunCostStore(dbPath),
    new SqliteInstructionLoadStore(dbPath),
  ];
  for (const store of stores) store.close();
  const db = new Database(dbPath, { readonly: true });
  const rows = db
    .prepare<[], { name: string }>(
      `SELECT m.name || '.' || c.name AS name FROM sqlite_master m JOIN pragma_table_info(m.name) c
       WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%' AND (c.type = 'TEXT' OR c.type = '') ORDER BY 1`,
    )
    .all();
  db.close();
  columns = rows.map((row) => row.name).filter((name) => !FTS_SHADOW.test(name.split('.')[0] ?? ''));
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('redaction coverage', () => {
  it('should list every persisted text column when the schema gains one', () => {
    expect(columns.filter((name) => !(name in TEXT_COLUMNS))).toEqual([]);
  });

  it('should list no column that the schema no longer has', () => {
    expect(Object.keys(TEXT_COLUMNS).filter((name) => !columns.includes(name))).toEqual([]);
  });

  it.each(Object.entries(TEXT_COLUMNS).filter((entry): entry is [string, Redacted] => 'writer' in entry[1]))('should find the redaction call for %s in the file that writes it', (_column, { writer, call }) => {
    expect(fs.readFileSync(path.resolve(__dirname, '..', '..', writer), 'utf8')).toContain(call);
  });
});

