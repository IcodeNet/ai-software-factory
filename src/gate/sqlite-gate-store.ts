import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JournalMode } from '../memory/sqlite-store';
import { GateRefusedError, type Approver, type AuditDecision, type AuditEntry, type BatchReject, type Gate, type GateDecision, type GateItem, type GatePolicy, type GateState } from '../ports/gate';
import { hashPayload } from './canonical';
import { redactGatePayload, redactGateText } from './redact';
import { GateNotFoundError, PENDING_STATES, SINGLE_ITEM_TYPES, type GateStore, type OpenGateInput, type OpenOptions, type ResumePoint } from './types';

/**
 * Additive only, like the run-event table: later versions add tables or nullable columns, never rename or drop,
 * so an older database file opens without a migration step. Triggers make the audit table append-only.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS gates (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    correlation_id TEXT NOT NULL,
    state TEXT NOT NULL,
    policy TEXT NOT NULL,
    opened_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    confirmed_by TEXT,
    confirmed_at TEXT,
    resume TEXT,
    resumed_at TEXT
  );
  CREATE INDEX IF NOT EXISTS gates_state ON gates (state, expires_at);
  CREATE TABLE IF NOT EXISTS gate_items (
    gate_id TEXT NOT NULL,
    id TEXT NOT NULL,
    position INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL,
    hash TEXT NOT NULL,
    origin TEXT NOT NULL,
    decision TEXT,
    PRIMARY KEY (gate_id, id)
  );
  CREATE TABLE IF NOT EXISTS gate_audit (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    who TEXT NOT NULL,
    at TEXT NOT NULL,
    gate_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    before_hash TEXT NOT NULL,
    after_hash TEXT NOT NULL,
    decision TEXT NOT NULL,
    reason TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS gate_audit_gate ON gate_audit (gate_id, seq);
  CREATE TRIGGER IF NOT EXISTS gate_audit_no_update BEFORE UPDATE ON gate_audit BEGIN SELECT RAISE(ABORT, 'gate_audit is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS gate_audit_no_delete BEFORE DELETE ON gate_audit BEGIN SELECT RAISE(ABORT, 'gate_audit is append-only'); END;
`;

interface GateRow {
  id: string;
  workflow_id: string;
  step_id: string;
  correlation_id: string;
  state: GateState;
  policy: string;
  opened_at: string;
  expires_at: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
}

type ItemDecision = 'approve' | 'edit' | 'reject' | 'add';

interface ItemRow {
  id: string;
  position: number;
  type: string;
  payload: string;
  hash: string;
  origin: GateItem['origin'];
  decision: ItemDecision | null;
}

interface AuditRow {
  who: string;
  at: string;
  gate_id: string;
  item_id: string;
  before_hash: string;
  after_hash: string;
  decision: AuditDecision;
  reason: string;
}

interface AuditWrite {
  who: string;
  gateId: string;
  itemId: string;
  beforeHash: string;
  afterHash: string;
  decision: AuditDecision;
  reason: string;
}

export interface GateStoreOptions {
  journalMode?: JournalMode;
  now?: () => Date;
  /** Called soon after expiry moves a gate to `expired`, once the change is saved; a throw is caught and ignored. */
  onExpired?: (gate: Gate) => void;
}

const AUDIT_COLUMNS = 'who, at, gate_id, item_id, before_hash, after_hash, decision, reason';
const GATE_COLUMNS = 'id, workflow_id, step_id, correlation_id, state, policy, opened_at, expires_at, confirmed_by, confirmed_at';
const MAX_REASON_CHARS = 2_000;
const HOUR_MS = 3_600_000;

function toAuditEntry(row: AuditRow): AuditEntry {
  return { who: row.who, when: row.at, gateId: row.gate_id, itemId: row.item_id, beforeHash: row.before_hash, afterHash: row.after_hash, decision: row.decision, reason: row.reason };
}

function cleanReason(reason: string | undefined): string {
  return redactGateText((reason ?? '').trim()).slice(0, MAX_REASON_CHARS);
}

/** Gate-level audit entries hash the ordered item hashes, so they still prove which content was confirmed. */
function gateHash(items: Pick<ItemRow, 'hash'>[]): string {
  return hashPayload(items.map((item) => item.hash));
}

function isAccepted(decision: ItemDecision | null): boolean {
  return decision === 'approve' || decision === 'edit' || decision === 'add';
}

/** Undecided items keep the gate open; once all are decided, one accepted item is enough to await the final yes. */
function stateAfterDecisions(items: ItemRow[]): GateState {
  const allDecided = items.every((item) => item.decision !== null);
  if (!allDecided) return 'open';
  return items.some((item) => isAccepted(item.decision)) ? 'decided' : 'rejected';
}

/** Gates, their items and the audit log, in the same SQLite file as lessons and run events. */
export class SqliteGateStore implements GateStore {
  readonly id = 'sqlite';
  private readonly db: Database.Database;
  private readonly now: () => Date;
  private readonly onExpired: ((gate: Gate) => void) | undefined;

  constructor(dbPath: string, options: GateStoreOptions = {}) {
    this.onExpired = options.onExpired;
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.now = options.now ?? (() => new Date());
  }

  async open<T>(gate: OpenGateInput<T>, options: OpenOptions = {}): Promise<Gate<T>> {
    if (gate.items.length === 0) throw new GateRefusedError(gate.id, 'a gate needs at least one item');
    if (!(gate.policy.expiresAfterHours > 0)) throw new GateRefusedError(gate.id, 'expiresAfterHours must be positive');
    const openedAt = this.now();
    const expiresAt = new Date(openedAt.getTime() + gate.policy.expiresAfterHours * HOUR_MS);
    const resume = options.resume ? JSON.stringify(redactGatePayload(options.resume)) : null;
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO gates (id, workflow_id, step_id, correlation_id, state, policy, opened_at, expires_at, resume) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(gate.id, gate.workflowId, gate.stepId, gate.correlationId, 'open', JSON.stringify(gate.policy), openedAt.toISOString(), expiresAt.toISOString(), resume);
      gate.items.forEach((item, position) => this.insertItem(gate.id, { id: item.id, position, type: item.type, payload: item.payload, origin: item.origin, decision: null }));
    })();
    return this.load<T>(gate.id);
  }

  async get<T>(gateId: string): Promise<Gate<T> | undefined> {
    if (!this.row(gateId)) return undefined;
    this.expireIfDue(gateId);
    return this.load<T>(gateId);
  }

  async listPending(): Promise<Gate[]> {
    await this.expireDue();
    const ids = this.db.prepare<[], { id: string }>(`SELECT id FROM gates WHERE state IN ('open', 'decided') ORDER BY opened_at, id`).all();
    return ids.map((row) => this.load(row.id));
  }

  async decide<T>(gateId: string, approver: Approver, decision: GateDecision<T> | BatchReject): Promise<Gate<T>> {
    this.db.transaction(() => {
      this.liveGate(gateId, approver);
      this.applyDecision(gateId, approver.id, decision);
      this.setState(gateId, stateAfterDecisions(this.items(gateId)));
    })();
    return this.load<T>(gateId);
  }

  async confirm<T>(gateId: string, approver: Approver): Promise<Gate<T>> {
    this.db.transaction(() => {
      const gate = this.liveGate(gateId, approver);
      if (gate.state !== 'decided') throw new GateRefusedError(gateId, 'every item needs a decision before confirming');
      const policy = JSON.parse(gate.policy) as GatePolicy;
      if (policy.requireSecondPerson && this.editors(gateId).includes(approver.id)) throw new GateRefusedError(gateId, 'the confirmer must differ from anyone who edited');
      this.db.prepare(`UPDATE gates SET state = 'confirmed', confirmed_by = ?, confirmed_at = ? WHERE id = ?`).run(approver.id, this.now().toISOString(), gateId);
      const hash = gateHash(this.items(gateId));
      this.appendAudit({ who: approver.id, gateId, itemId: gateId, beforeHash: hash, afterHash: hash, decision: 'confirm', reason: '' });
    })();
    return this.load<T>(gateId);
  }

  async audit(gateId: string): Promise<AuditEntry[]> {
    return this.db.prepare<[string], AuditRow>(`SELECT ${AUDIT_COLUMNS} FROM gate_audit WHERE gate_id = ? ORDER BY seq`).all(gateId).map(toAuditEntry);
  }

  async auditLog(): Promise<AuditEntry[]> {
    return this.db.prepare<[], AuditRow>(`SELECT ${AUDIT_COLUMNS} FROM gate_audit ORDER BY seq`).all().map(toAuditEntry);
  }

  /** Gates a person decided, confirmed or rejected in the window; an expiry is written by `system` and is not counted. */
  answeredBetween(fromIso: string, toIso: string): number {
    return this.db.prepare<[string, string], { count: number }>(`SELECT COUNT(DISTINCT gate_id) AS count FROM gate_audit WHERE who <> 'system' AND at >= ? AND at <= ?`).get(fromIso, toIso)?.count ?? 0;
  }

  async expireDue(): Promise<string[]> {
    const due = this.db.prepare<[string], { id: string }>(`SELECT id FROM gates WHERE state IN ('open', 'decided') AND expires_at <= ? ORDER BY expires_at`).all(this.now().toISOString());
    return due.filter((row) => this.expireIfDue(row.id)).map((row) => row.id);
  }

  async resumePoint(gateId: string): Promise<ResumePoint | undefined> {
    const row = this.db.prepare<[string], { resume: string | null }>('SELECT resume FROM gates WHERE id = ?').get(gateId);
    return row?.resume ? (JSON.parse(row.resume) as ResumePoint) : undefined;
  }

  async claimResume(gateId: string): Promise<boolean> {
    const result = this.db.prepare(`UPDATE gates SET resumed_at = ? WHERE id = ? AND state = 'confirmed' AND resumed_at IS NULL`).run(this.now().toISOString(), gateId);
    return result.changes === 1;
  }

  /** Confirmed gates of one workflow step whose resume claim was never taken, oldest first. */
  async confirmedUnresumed(workflowId: string, stepId: string): Promise<{ id: string; correlationId: string }[]> {
    return this.db.prepare<[string, string], { id: string; correlation_id: string }>(`SELECT id, correlation_id FROM gates WHERE workflow_id = ? AND step_id = ? AND state = 'confirmed' AND resumed_at IS NULL ORDER BY confirmed_at, id`).all(workflowId, stepId).map((row) => ({ id: row.id, correlationId: row.correlation_id }));
  }

  /** Rejected and expired gates of one workflow step, for a startup sweep that ends rows a crash left waiting. */
  async endedFor(workflowId: string, stepId: string): Promise<{ id: string; correlationId: string; state: 'rejected' | 'expired' }[]> {
    return this.db.prepare<[string, string], { id: string; correlation_id: string; state: 'rejected' | 'expired' }>(`SELECT id, correlation_id, state FROM gates WHERE workflow_id = ? AND step_id = ? AND state IN ('rejected', 'expired') ORDER BY opened_at, id`).all(workflowId, stepId).map((row) => ({ id: row.id, correlationId: row.correlation_id, state: row.state }));
  }

  async latestFor(workflowId: string, stepId: string, correlationId: string): Promise<Gate | undefined> {
    const row = this.db.prepare<[string, string, string], { id: string }>('SELECT id FROM gates WHERE workflow_id = ? AND step_id = ? AND correlation_id = ? ORDER BY opened_at DESC, rowid DESC LIMIT 1').get(workflowId, stepId, correlationId);
    return row === undefined ? undefined : this.get(row.id);
  }

  async claimRevision(gateId: string): Promise<boolean> {
    const result = this.db.prepare(`UPDATE gates SET resumed_at = ? WHERE id = ? AND state = 'rejected' AND resumed_at IS NULL`).run(this.now().toISOString(), gateId);
    return result.changes === 1;
  }

  async wasResumed(gateId: string): Promise<boolean> {
    return this.db.prepare<[string], { resumed_at: string | null }>('SELECT resumed_at FROM gates WHERE id = ?').get(gateId)?.resumed_at != null;
  }

  isHealthy(): boolean {
    return this.db.prepare<[], { ok: number }>('SELECT 1 AS ok').get()?.ok === 1;
  }

  close(): void {
    this.db.close();
  }

  private applyDecision<T>(gateId: string, who: string, decision: GateDecision<T> | BatchReject): void {
    const items = this.items(gateId);
    const requireItem = (itemId: string): ItemRow => {
      const item = items.find((candidate) => candidate.id === itemId);
      if (!item) throw new GateRefusedError(gateId, `item ${itemId} is not on this gate`);
      return item;
    };
    const requireReason = (reason: string): string => {
      const cleaned = cleanReason(reason);
      if (cleaned.length === 0) throw new GateRefusedError(gateId, `${decision.kind} needs a reason`);
      return cleaned;
    };
    switch (decision.kind) {
      case 'approve': {
        const item = requireItem(decision.itemId);
        this.setDecision(gateId, item.id, 'approve');
        this.appendAudit({ who, gateId, itemId: item.id, beforeHash: item.hash, afterHash: item.hash, decision: 'approve', reason: cleanReason(decision.reason) });
        return;
      }
      case 'reject': {
        const item = requireItem(decision.itemId);
        const reason = requireReason(decision.reason);
        this.setDecision(gateId, item.id, 'reject');
        this.appendAudit({ who, gateId, itemId: item.id, beforeHash: item.hash, afterHash: item.hash, decision: 'reject', reason });
        return;
      }
      case 'batch_reject': {
        const reason = requireReason(decision.reason);
        if (decision.itemIds.length === 0) throw new GateRefusedError(gateId, 'batch_reject needs at least one item');
        for (const item of decision.itemIds.map(requireItem)) {
          this.setDecision(gateId, item.id, 'reject');
          this.appendAudit({ who, gateId, itemId: item.id, beforeHash: item.hash, afterHash: item.hash, decision: 'reject', reason });
        }
        return;
      }
      case 'edit': {
        const item = requireItem(decision.itemId);
        const reason = requireReason(decision.reason);
        const payload = redactGatePayload(decision.payload);
        const hash = hashPayload(payload);
        this.db.prepare(`UPDATE gate_items SET payload = ?, hash = ?, decision = 'edit' WHERE gate_id = ? AND id = ?`).run(JSON.stringify(payload ?? null), hash, gateId, item.id);
        this.appendAudit({ who, gateId, itemId: item.id, beforeHash: item.hash, afterHash: hash, decision: 'edit', reason });
        return;
      }
      case 'add': {
        const single = items.find((item) => SINGLE_ITEM_TYPES.includes(item.type));
        if (single !== undefined) throw new GateRefusedError(gateId, `a ${single.type} gate holds one item; edit item ${single.id} instead of adding another`);
        const reason = requireReason(decision.reason);
        const itemId = `human-${items.length + 1}`;
        const hash = this.insertItem(gateId, { id: itemId, position: items.length, type: items[0]?.type ?? 'item', payload: decision.payload, origin: 'human', decision: 'add' });
        this.appendAudit({ who, gateId, itemId, beforeHash: '', afterHash: hash, decision: 'add', reason });
        return;
      }
    }
  }

  private editors(gateId: string): string[] {
    return this.db.prepare<[string], { who: string }>(`SELECT DISTINCT who FROM gate_audit WHERE gate_id = ? AND decision IN ('edit', 'add')`).all(gateId).map((row) => row.who);
  }

  private row(gateId: string): GateRow | undefined {
    return this.db.prepare<[string], GateRow>(`SELECT ${GATE_COLUMNS} FROM gates WHERE id = ?`).get(gateId);
  }

  private items(gateId: string): ItemRow[] {
    return this.db.prepare<[string], ItemRow>('SELECT id, position, type, payload, hash, origin, decision FROM gate_items WHERE gate_id = ? ORDER BY position').all(gateId);
  }

  private load<T>(gateId: string): Gate<T> {
    const row = this.row(gateId);
    if (!row) throw new GateNotFoundError(gateId);
    const items: GateItem<T>[] = this.items(gateId).map((item) => ({ id: item.id, type: item.type, payload: JSON.parse(item.payload) as T, hash: item.hash, origin: item.origin }));
    return {
      id: row.id,
      workflowId: row.workflow_id,
      stepId: row.step_id,
      correlationId: row.correlation_id,
      state: row.state,
      policy: JSON.parse(row.policy) as GatePolicy,
      items,
      openedAt: row.opened_at,
      expiresAt: row.expires_at,
      ...(row.confirmed_by === null ? {} : { confirmedBy: row.confirmed_by }),
      ...(row.confirmed_at === null ? {} : { confirmedAt: row.confirmed_at }),
    };
  }

  /** Expiry is checked on every touch, not only by the sweep, so an overdue gate can never be acted on. */
  private expireIfDue(gateId: string): boolean {
    const expired = this.expireInTransaction(gateId);
    const listener = this.onExpired;
    // After the caller's transaction ends, which can roll the expiry back, so the gate is read again first.
    if (expired && listener !== undefined) {
      setImmediate(() => {
        try {
          const gate = this.load(gateId);
          if (gate.state === 'expired') listener(gate);
        } catch {
          // A listener must not stop a read, and a closed store has nothing to report.
        }
      });
    }
    return expired;
  }

  private expireInTransaction(gateId: string): boolean {
    return this.db.transaction(() => {
      const row = this.row(gateId);
      if (!row || !PENDING_STATES.includes(row.state) || row.expires_at > this.now().toISOString()) return false;
      this.setState(gateId, 'expired');
      const hash = gateHash(this.items(gateId));
      const hours = (JSON.parse(row.policy) as GatePolicy).expiresAfterHours;
      this.appendAudit({ who: 'system', gateId, itemId: gateId, beforeHash: hash, afterHash: hash, decision: 'expire', reason: `no final confirmation within ${hours} hour(s)` });
      return true;
    })();
  }

  private liveGate(gateId: string, approver: Approver): GateRow {
    if (!this.row(gateId)) throw new GateNotFoundError(gateId);
    this.expireIfDue(gateId);
    const row = this.row(gateId) as GateRow;
    if (!PENDING_STATES.includes(row.state)) throw new GateRefusedError(gateId, `gate is ${row.state}`);
    if (approver.id.trim().length === 0) throw new GateRefusedError(gateId, 'approver has no id');
    const policy = JSON.parse(row.policy) as GatePolicy;
    if (!approver.roles.includes(policy.requiredApproverRole)) throw new GateRefusedError(gateId, `approver lacks role ${policy.requiredApproverRole}`);
    return row;
  }

  private setState(gateId: string, state: GateState): void {
    this.db.prepare('UPDATE gates SET state = ? WHERE id = ?').run(state, gateId);
  }

  private setDecision(gateId: string, itemId: string, decision: ItemDecision): void {
    this.db.prepare('UPDATE gate_items SET decision = ? WHERE gate_id = ? AND id = ?').run(decision, gateId, itemId);
  }

  /** The caller's hash is ignored: the stored hash is always of the redacted payload actually written. */
  private insertItem(gateId: string, item: Omit<ItemRow, 'payload' | 'hash'> & { payload: unknown }): string {
    const redacted = redactGatePayload(item.payload) ?? null;
    const hash = hashPayload(redacted);
    this.db
      .prepare('INSERT INTO gate_items (gate_id, id, position, type, payload, hash, origin, decision) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(gateId, item.id, item.position, item.type, JSON.stringify(redacted), hash, item.origin, item.decision);
    return hash;
  }

  private appendAudit(entry: AuditWrite): void {
    this.db
      .prepare(`INSERT INTO gate_audit (${AUDIT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(entry.who, this.now().toISOString(), entry.gateId, entry.itemId, entry.beforeHash, entry.afterHash, entry.decision, entry.reason);
  }
}

/** Gate ids reach URLs, so they keep to the same narrow character set as run ids. */
export function newGateId(workflowId: string, eventId: string): string {
  const safe = eventId.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 100);
  return `${workflowId}:${safe}:${randomUUID().slice(0, 8)}`;
}

export const GATE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,200}$/;
