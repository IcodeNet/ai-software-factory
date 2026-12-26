import Database from 'better-sqlite3';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { redactText } from '../events/redact';
import { redactGatePayload, redactGateText } from '../gate/redact';
import type { JournalMode } from '../memory/sqlite-store';
import { eventIdOf } from '../ports/run-event';

export const JOB_STATES = ['queued', 'running', 'done', 'failed', 'quarantined'] as const;

export type JobState = (typeof JOB_STATES)[number];

export type FinalJobState = Extract<JobState, 'done' | 'failed' | 'quarantined'>;

/** What the caller hands over at accept time. All three are redacted before they are written. */
export interface JobRecordInput {
  source: string;
  summary: string;
  /** Enough to rebuild the job after a restart; stored redacted, so secrets are masked in a replayed run. */
  payload: unknown;
}

export interface JobRow {
  id: string;
  key: string;
  source: string;
  summary: string;
  state: JobState;
  attempts: number;
  recoveries: number;
  createdAt: string;
  updatedAt: string;
  payload: unknown;
  lastError?: string;
  /** What the run produced, in one masked line: a pull request, a pushed branch, or why it was held. */
  result?: string;
}

/** A job as the dashboard sees it: everything but the payload, which can hold ticket text. */
export type JobSummary = Omit<JobRow, 'payload'>;

/** A job in a metrics window; `ticket` is false for defects, alerts, changes and signals. */
export type WindowJob = JobSummary & { ticket: boolean };

/** A steering note a person sent to a live run. Only its length is kept, never its text (ADR 0134). */
export interface SteerRow {
  key: string;
  runId: string;
  who: string;
  noteChars: number;
  at: string;
}

export interface JobListing {
  /** One count per state, zero included, so the page never has to guess a missing key. */
  counts: Record<JobState, number>;
  jobs: JobSummary[];
}

export interface RecoveryResult {
  /** Back in `queued`, each with the state it was left in. */
  requeued: Array<JobRow & { leftIn: JobState }>;
  /** Interrupted while running after an earlier recovery; parked as `quarantined` for a human. */
  abandoned: JobRow[];
}

export interface AeepDispatchIdentity {
  taskId: string;
  fence: number;
  key: string;
  payloadSha256: string;
}

export interface AeepDispatchReceipt {
  dispatchKey: string;
  payloadSha256: string;
  jobId: string;
  state: JobState;
  /** The pull request the read-only observer bound to this job. Absent until it is bound. */
  pullRequestNumber?: number;
  /** Present only when the fence is revoked and an attempt had started: what is known about that attempt now. */
  revokedEffect?: AeepRevokedEffect;
}

/** One dispatch as the repair job reads it. The same shape as `AeepRepairJobView` in the gateway code. */
export interface AeepRepairJobRow {
  key: string;
  state: 'started' | 'bound' | 'unresolved' | 'revoked' | 'cancelled';
  boundPullRequestNumber?: number;
  sinceMs?: number;
  /** True when a close claim for this key is `unconfirmed` (a close whose answer was lost) or `closing` (never taken over). */
  closeClaimOpen?: true;
}

export type AeepReservation = { kind: 'reserved' | 'existing'; receipt: AeepDispatchReceipt } | { kind: 'conflict' };

/** Exact intended PR tuple. This identity is neither effect nor completion authority. */
export interface AeepPrIntent {
  dispatchKey: string;
  payloadSha256: string;
  jobId: string;
  repository: string;
  baseSha: string;
  headSha: string;
}

export interface AeepPrObservation extends AeepPrIntent {
  pullRequestNumber: number;
}

export type AeepPrAttemptResult = 'reserved' | 'uncertain' | 'already-bound' | 'conflict' | 'missing' | 'fenced';

export type AeepPrBindingResult = 'bound' | 'existing' | 'conflict' | 'missing';

/** What the fence store says about a lease generation (ADR 0139 Decision 3, "Fence"). */
export type AeepFenceStatus = 'ok' | 'stale' | 'revoked';

/** The highest generation the fence accepts (2,147,483,647). The cap only bounds the number. A correctly signed
 * message at exactly this value still revokes the task for good, because no later generation can exceed it. A
 * message above it is refused as invalid. */
export const AEEP_MAX_FENCE = 2_147_483_647;

/** The revocation acknowledgement (ADR 0139 Decision 3, "Acknowledgement content"). It covers every generation the
 * revocation reaches: an effect started at or below the revoked generation counts as possibly in flight. */
export type AeepRevocationEffectState = 'no-effect-started' | 'effect-may-be-in-flight';

export type AeepRevocationResult = { kind: 'revoked' | 'replayed'; effect: AeepRevocationEffectState };

/** The right to close one pull request on one key (ADR 0139, Decision 6). `generation` rises each time the key is claimed again,
 * so a holder that was replaced cannot act on its old claim. */
export interface AeepCloseClaimHandle { key: string; pullRequestNumber: number; generation: number }

/** Why a claim was not granted. Fixed vocabulary. */
export type AeepCloseClaimRefusal = 'unknown-key' | 'in-flight' | 'within-window' | 'bound' | 'revoked' | 'number-bound-elsewhere' | 'live-claim' | 'unconfirmed';

export type AeepCloseClaimResult = { kind: 'claimed'; claim: AeepCloseClaimHandle } | { kind: 'refused'; reason: AeepCloseClaimRefusal };

/** `held`: taken and not yet settled. `completed`: the close was made. `released`: nothing was closed. `voided`: the key was
 * bound after the claim, so the holder may not close. `unconfirmed`: the close was asked for and the answer was lost. */
export type AeepCloseClaimState = 'held' | 'closing' | 'completed' | 'released' | 'voided' | 'unconfirmed';

export type AeepEffectStartResult = 'started' | 'fenced' | 'conflict' | 'already-bound' | 'uncertain' | 'missing';

/** Why the gateway's effect ended. Fixed vocabulary, so the column needs no redaction. */
export type AeepEffectEndReason = 'completed' | 'revoked' | 'deadline' | 'failed' | 'authority-lost';

/** How a reassignment hold was settled (issue #105). `did-not-land`: a listing of the head in any state found no pull
 * request. `closed-by-repair`: that listing found only closed pull requests, each with a repair closing record, so every
 * pull request the head ever had was closed by the repair job and was still closed when listed. `cleared-by-operator`: a person decided. */
export type AeepSettlementOutcome = 'did-not-land' | 'closed-by-repair' | 'cleared-by-operator';

/** What a revoked, started attempt looks like on the lookup and status reads. `effect-may-be-in-flight`,
 * `landed-and-bound` (a pull request bound after an evidence settlement, or with none) and `landed-after-settlement`
 * (later evidence showed a pull request that the evidence settlement said was not there) keep the hold; the outcomes release it. */
export type AeepRevokedEffect = 'effect-may-be-in-flight' | 'landed-and-bound' | 'landed-after-settlement' | AeepSettlementOutcome;

/** The only evidence a settlement may rest on: the read-only observer's list of every pull request on the key's head, in
 * any state, taken at `observedAtMs` (the time before the read began). The repair job's closing records count only
 * through such a list, so a close that was later reopened, or a head that also had another pull request, never settles. */
export type AeepSettlementEvidence = { source: 'observer'; observedAtMs: number; pullRequests: ReadonlyArray<{ number: number; open: boolean }> };

/** `list-incomplete`: the list misses a pull request that the repair job recorded closing on this head, so it is stale
 * or cut short and proves nothing. `listed-before-close`: the list was taken before the latest repair close on the key,
 * so it cannot show that the pull request stayed closed after it (a run that outlived its timeout can record a close late). `contradicts-completed-effect`: the calls ended `completed`, so the gateway read its pull request back, and an empty
 * list after that shows the list is wrong (stale, or filtered too narrowly), not that nothing landed. A person decides. */
export type AeepSettlementRefusal = 'unknown-key' | 'not-revoked' | 'nothing-started' | 'bound' | 'in-flight' | 'evidence-too-early'
  | 'pull-request-open' | 'closed-elsewhere' | 'no-evidence' | 'contradicts-completed-effect' | 'list-incomplete' | 'listed-before-close';

/** A second settlement never overwrites the first: it answers `already-settled` with the outcome that stands
 * (`cleared-by-operator` once a person has cleared the hold), or `contradicts-settlement` (with the job id, for the
 * warning) when its evidence shows a pull request the first one said was not there, or one open after a clearance. */
export type AeepSettlementResult = { kind: 'settled' | 'already-settled'; outcome: AeepSettlementOutcome }
  | { kind: 'contradicts-settlement'; outcome: AeepSettlementOutcome; jobId: string } | { kind: 'refused'; reason: AeepSettlementRefusal };

/** What the repair job's open listing means for a key: nothing when it is not settled, else as for a later list of the head. */
export type AeepOpenObservationResult = { kind: 'not-settled' } | AeepLaterEvidenceResult;

/** How evidence on a key that is already settled is answered. */
type AeepLaterEvidenceResult = { kind: 'already-settled'; outcome: AeepSettlementOutcome } | { kind: 'contradicts-settlement'; outcome: AeepSettlementOutcome; jobId: string };

/** `contradicts-settlement`: the key was settled as `did-not-land`, so this close shows that something did land. */
export type AeepRepairCloseResult = { kind: 'recorded' } | { kind: 'contradicts-settlement'; outcome: AeepSettlementOutcome; jobId: string };

export type AeepHoldClearRefusal = 'unknown-job' | 'not-revoked' | 'nothing-started' | 'in-flight';

export type AeepHoldClearResult = { kind: 'cleared'; dispatchKey: string; clearedAtMs: number } | { kind: 'already-settled'; outcome: AeepSettlementOutcome }
  | { kind: 'refused'; reason: AeepHoldClearRefusal };

export interface AeepSettlementRecord {
  outcome: AeepSettlementOutcome;
  evidence: 'observer' | 'operator';
  /** When the evidence was taken: the listing of the head, or the operator's clearance. */
  evidenceAtMs: number;
  settledAtMs: number;
  operator?: string;
  reason?: string;
  /** The first later evidence that contradicted an evidence settlement: a list of the head, a repair closing record, or
   * an open pull request in the repair job's own listing. */
  contradiction?: { source: AeepContradictionSource; seenAtMs: number };
  /** The first operator clearance of a hold that a binding or a contradiction brought back after an evidence settlement. */
  clearance?: { operator: string; reason: string; clearedAtMs: number };
  /** Contradicting evidence after the first, oldest first: each brought the hold back after an operator clearance. */
  laterContradictions?: Array<{ source: AeepContradictionSource; seenAtMs: number }>;
  /** Clearances after the first, each of a hold that such evidence brought back, oldest first. */
  laterClearances?: Array<{ operator: string; reason: string; clearedAtMs: number }>;
}

/** Where contradicting evidence came from. Fixed vocabulary, so the column needs no redaction. */
export type AeepContradictionSource = 'observer' | 'repair' | 'repair-listing';

/** What the ledger knows about a settled hold: how many operator clearances stand (a direct one counts), when the latest
 * was, and whether evidence written since that latest clearance (or since the settlement, with none) brought the hold back. */
interface AeepHoldView { clearances: number; clearedAtMs?: number; restored: boolean }

/** An operator handle: the same shape as a gate approver. */
const AEEP_OPERATOR_ID = /^[A-Za-z0-9._-]{1,64}$/;
const MAX_CLEAR_REASON_CHARS = 500;

export interface JobLedgerPort {
  /** Writes a `queued` row and returns its id. Throws when the write fails, so the caller can refuse the job. */
  record(key: string, input: JobRecordInput): string;
  /** True when a job with this key was recorded at or after `since` (ISO time), in any state. */
  hasKeySince(key: string, since: string): boolean;
  /** Moves `queued` to `running` and counts the attempt. False means another runner already holds it. */
  claim(id: string): boolean;
  finish(id: string, state: FinalJobState, error?: string, result?: string): void;
  recover(): RecoveryResult;
  purgeFinished(days: number): number;
  close(): void;
}

/**
 * Additive only, like the other tables in this file. Columns added after the first version are listed in
 * LATER_COLUMNS and added with ALTER TABLE when an older file lacks them, so no migration step is needed.
 */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS job_ledger (
    id TEXT PRIMARY KEY,
    job_key TEXT NOT NULL,
    source TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload TEXT NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS job_ledger_state ON job_ledger (state, created_at);
  CREATE INDEX IF NOT EXISTS job_ledger_key ON job_ledger (job_key, created_at);
  CREATE TABLE IF NOT EXISTS steering_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_key TEXT NOT NULL,
    run_id TEXT NOT NULL,
    who TEXT NOT NULL,
    note_chars INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS steering_notes_created ON steering_notes (created_at);
  CREATE TABLE IF NOT EXISTS aeep_fence (
    task_hash TEXT PRIMARY KEY,
    highest_fence INTEGER NOT NULL,
    revoked_through INTEGER NOT NULL DEFAULT 0
  );
  -- Spent nonces are pruned by pruneAeepRevocationNonces once no message that carries one can still be accepted.
  CREATE TABLE IF NOT EXISTS aeep_revocation_nonce (
    nonce_hash TEXT PRIMARY KEY,
    seen_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS aeep_revocation_nonce_seen ON aeep_revocation_nonce (seen_at_ms);
  CREATE TABLE IF NOT EXISTS aeep_effect (
    dispatch_key TEXT PRIMARY KEY,
    task_hash TEXT NOT NULL,
    fence INTEGER NOT NULL,
    job_id TEXT NOT NULL,
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    end_reason TEXT
  );
  -- One row per (key, pull request): the holder's right to close it. Additive, so an older file gets it on open.
  CREATE TABLE IF NOT EXISTS aeep_close_claim (
    dispatch_key TEXT NOT NULL,
    pull_request_number INTEGER NOT NULL,
    generation INTEGER NOT NULL,
    state TEXT NOT NULL,
    claimed_at_ms INTEGER NOT NULL,
    settled_at_ms INTEGER,
    PRIMARY KEY (dispatch_key, pull_request_number)
  );
  -- The repair job's closing record: it closed this pull request on a revoked key, from a listing taken at listed_at_ms. It settles nothing alone.
  CREATE TABLE IF NOT EXISTS aeep_repair_close (
    dispatch_key TEXT NOT NULL,
    pull_request_number INTEGER NOT NULL,
    listed_at_ms INTEGER NOT NULL,
    closed_at_ms INTEGER NOT NULL,
    PRIMARY KEY (dispatch_key, pull_request_number)
  );
  -- Each later close of a pull request the repair job had already closed on the key, append-only. The first record above
  -- stands; these keep the later close times, so a listing is dated against the latest close (see settleAeepEffect).
  CREATE TABLE IF NOT EXISTS aeep_repair_reclose (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dispatch_key TEXT NOT NULL,
    pull_request_number INTEGER NOT NULL,
    listed_at_ms INTEGER NOT NULL,
    closed_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS aeep_repair_reclose_key ON aeep_repair_reclose (dispatch_key);
  -- One settled reassignment hold per key. Written once and never overwritten; operator and reason are set only for an operator clearance.
  CREATE TABLE IF NOT EXISTS aeep_settlement (
    dispatch_key TEXT PRIMARY KEY,
    outcome TEXT NOT NULL,
    evidence TEXT NOT NULL,
    evidence_at_ms INTEGER NOT NULL,
    settled_at_ms INTEGER NOT NULL,
    operator TEXT,
    reason TEXT
  );
  -- Later evidence that brought a settled hold back (issue #105), append-only. cleared_before counts the operator clearances
  -- that existed when it was written, so the hold stands while a row exists with that count equal to the current one.
  CREATE TABLE IF NOT EXISTS aeep_settlement_contradiction (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dispatch_key TEXT NOT NULL,
    source TEXT NOT NULL,
    seen_at_ms INTEGER NOT NULL,
    recorded_at_ms INTEGER NOT NULL,
    cleared_before INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS aeep_settlement_contradiction_key ON aeep_settlement_contradiction (dispatch_key, cleared_before);
  -- An operator's clearance of a hold that came back after a settlement (issue #105), append-only: the settlement row is kept as it was.
  CREATE TABLE IF NOT EXISTS aeep_hold_clearance (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dispatch_key TEXT NOT NULL,
    operator TEXT NOT NULL,
    reason TEXT NOT NULL,
    cleared_at_ms INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS aeep_hold_clearance_key ON aeep_hold_clearance (dispatch_key);
  -- The settlement record and its later evidence are append-only in the database too, as gate_audit is (src/gate/sqlite-gate-store.ts).
  CREATE TRIGGER IF NOT EXISTS aeep_settlement_no_update BEFORE UPDATE ON aeep_settlement BEGIN SELECT RAISE(ABORT, 'aeep_settlement is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_settlement_no_delete BEFORE DELETE ON aeep_settlement BEGIN SELECT RAISE(ABORT, 'aeep_settlement is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_settlement_contradiction_no_update BEFORE UPDATE ON aeep_settlement_contradiction BEGIN SELECT RAISE(ABORT, 'aeep_settlement_contradiction is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_settlement_contradiction_no_delete BEFORE DELETE ON aeep_settlement_contradiction BEGIN SELECT RAISE(ABORT, 'aeep_settlement_contradiction is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_hold_clearance_no_update BEFORE UPDATE ON aeep_hold_clearance BEGIN SELECT RAISE(ABORT, 'aeep_hold_clearance is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_hold_clearance_no_delete BEFORE DELETE ON aeep_hold_clearance BEGIN SELECT RAISE(ABORT, 'aeep_hold_clearance is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_repair_reclose_no_update BEFORE UPDATE ON aeep_repair_reclose BEGIN SELECT RAISE(ABORT, 'aeep_repair_reclose is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS aeep_repair_reclose_no_delete BEFORE DELETE ON aeep_repair_reclose BEGIN SELECT RAISE(ABORT, 'aeep_repair_reclose is append-only'); END;
`;

/** Held rows with no newer row for the same key; the inner lookup uses `job_ledger_key`. Exported so a test can read its query plan. */
export const LATEST_HELD_FROM = `FROM job_ledger held WHERE held.state = 'quarantined' AND held.dispatch_key IS NULL AND NOT EXISTS (
  SELECT 1 FROM job_ledger later WHERE later.job_key = held.job_key AND (later.created_at > held.created_at OR (later.created_at = held.created_at AND later.id > held.id)))`;

const LATER_COLUMNS: ReadonlyArray<[name: string, definition: string]> = [
  ['recoveries', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_error', 'TEXT'],
  ['result', 'TEXT'],
  ['dispatch_key', 'TEXT'],
  ['dispatch_task_hash', 'TEXT'],
  ['dispatch_payload_hash', 'TEXT'],
  ['dispatch_fence', 'INTEGER'],
  ['dispatch_pr_attempt_hash', 'TEXT'],
  ['dispatch_pr_identity_hash', 'TEXT'],
  ['dispatch_pr_binding_hash', 'TEXT'],
  ['dispatch_pr_number', 'INTEGER'],
  /** How many operator clearances stood on the key when its pull request was bound (issue #105). NULL on a binding made
   * before this column existed, which is read as 0: bound before every clearance, as the ledger assumed until then. */
  ['dispatch_pr_bound_clearances', 'INTEGER'],
];

const MAX_SUMMARY_CHARS = 200;
const MAX_ERROR_CHARS = 500;
const DAY_MS = 86_400_000;
const FINISHED: readonly FinalJobState[] = ['done', 'failed', 'quarantined'];

interface Row {
  id: string;
  job_key: string;
  source: string;
  summary: string;
  payload: string;
  state: JobState;
  attempts: number;
  recoveries: number;
  created_at: string;
  updated_at: string;
  last_error: string | null;
  result: string | null;
}

function toJobSummary(row: Omit<Row, 'payload'>): JobSummary {
  return {
    id: row.id,
    key: row.job_key,
    source: row.source,
    summary: row.summary,
    state: row.state,
    attempts: row.attempts,
    recoveries: row.recoveries,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
    ...(row.result === null ? {} : { result: row.result }),
  };
}

function toJobRow(row: Row): JobRow {
  return {
    id: row.id,
    key: row.job_key,
    source: row.source,
    summary: row.summary,
    state: row.state,
    attempts: row.attempts,
    recoveries: row.recoveries,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    payload: JSON.parse(row.payload) as unknown,
    ...(row.last_error === null ? {} : { lastError: row.last_error }),
    ...(row.result === null ? {} : { result: row.result }),
  };
}

export function redactJobError(message: string): string {
  return redactGateText(message).slice(0, MAX_ERROR_CHARS);
}

export interface JobLedgerOptions {
  journalMode?: JournalMode;
  now?: () => Date;
  newId?: () => string;
}

/** Accepted jobs and their state, in the gateway's SQLite file. One writer, so each update is one statement. */
export class SqliteJobLedger implements JobLedgerPort {
  private readonly db: Database.Database;
  private readonly now: () => Date;
  private readonly newId: () => string;

  constructor(dbPath: string, options: JobLedgerOptions = {}) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    const requestedJournal = options.journalMode ?? 'WAL';
    try {
      const actualJournal = this.db.pragma(`journal_mode = ${requestedJournal}`, { simple: true });
      if (actualJournal !== requestedJournal.toLowerCase() && !(dbPath === ':memory:' && actualJournal === 'memory'))
        throw new Error('Job ledger journal mode unavailable');
      // The effect marker must survive power loss before an external operation can be attempted.
      // EXTRA includes FULL sync and also syncs the rollback journal directory on DELETE commits.
      this.db.pragma('synchronous = EXTRA');
      if (this.db.pragma('synchronous', { simple: true }) !== 3)
        throw new Error('Job ledger durable sync unavailable');
      this.db.pragma('busy_timeout = 5000');
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.db.exec(SCHEMA);
    this.addMissingColumns();
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS job_ledger_dispatch_key ON job_ledger (dispatch_key) WHERE dispatch_key IS NOT NULL; CREATE UNIQUE INDEX IF NOT EXISTS job_ledger_dispatch_task ON job_ledger (dispatch_task_hash) WHERE dispatch_task_hash IS NOT NULL; CREATE UNIQUE INDEX IF NOT EXISTS job_ledger_dispatch_pr ON job_ledger (dispatch_pr_identity_hash) WHERE dispatch_pr_identity_hash IS NOT NULL;');
    this.now = options.now ?? (() => new Date());
    this.newId = options.newId ?? (() => `job-${randomUUID()}`);
  }

  private addMissingColumns(): void {
    const present = new Set(this.db.prepare<[], { name: string }>("SELECT name FROM pragma_table_info('job_ledger')").all().map((column) => column.name));
    for (const [name, definition] of LATER_COLUMNS) {
      if (!present.has(name)) this.db.exec(`ALTER TABLE job_ledger ADD COLUMN ${name} ${definition}`);
    }
  }

  record(key: string, input: JobRecordInput): string {
    const id = this.newId();
    const at = this.now().toISOString();
    this.db
      .prepare('INSERT INTO job_ledger (id, job_key, source, summary, payload, state, attempts, recoveries, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?)')
      .run(id, key, input.source, redactText(input.summary).slice(0, MAX_SUMMARY_CHARS), JSON.stringify(redactGatePayload(input.payload) ?? null), 'queued', at, at);
    return id;
  }

  hasKeySince(key: string, since: string): boolean {
    return this.db.prepare<[string, string], { found: number }>('SELECT 1 AS found FROM job_ledger WHERE job_key = ? AND created_at >= ? LIMIT 1').get(key, since) !== undefined;
  }

  /** Internal reservation only. The authenticated fenced ingress must validate the order and its digest before calling this method. */
  reserveAeepDispatch(input: AeepDispatchIdentity): AeepReservation {
    if (typeof input.taskId !== 'string' || !input.taskId.trim() || input.taskId.length > 128 || input.taskId !== input.taskId.trim() ||
        !Number.isSafeInteger(input.fence) || input.fence < 1 || input.fence > AEEP_MAX_FENCE ||
        typeof input.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(input.payloadSha256)) throw new Error('Invalid dispatch identity');
    const hash = (value: string): string => createHash('sha256').update(value, 'utf8').digest('hex');
    const expectedKey = hash(JSON.stringify(['aeep-dispatch-v1', input.taskId, input.fence]));
    if (input.key !== expectedKey) throw new Error('Invalid dispatch key');
    const taskHash = hash(JSON.stringify(['aeep-task-v1', input.taskId]));
    return this.db.transaction((): AeepReservation => {
      const row = this.db.prepare<[string], { id: string; dispatch_key: string; dispatch_payload_hash: string; dispatch_fence: number; state: JobState }>(
        'SELECT id, dispatch_key, dispatch_payload_hash, dispatch_fence, state FROM job_ledger WHERE dispatch_task_hash = ?',
      ).get(taskHash);
      if (row !== undefined) {
        if (row.dispatch_key !== input.key || row.dispatch_payload_hash !== input.payloadSha256 || row.dispatch_fence !== input.fence) return { kind: 'conflict' };
        return { kind: 'existing', receipt: { dispatchKey: row.dispatch_key, payloadSha256: row.dispatch_payload_hash, jobId: row.id, state: row.state } };
      }
      const id = this.record(input.key, { source: 'aeep', summary: 'Reserved engineering dispatch', payload: { kind: 'aeep-reserved-v1' } });
      this.db.prepare("UPDATE job_ledger SET state = 'quarantined', dispatch_key = ?, dispatch_task_hash = ?, dispatch_payload_hash = ?, dispatch_fence = ? WHERE id = ?")
        .run(input.key, taskHash, input.payloadSha256, input.fence, id);
      return { kind: 'reserved', receipt: { dispatchKey: input.key, payloadSha256: input.payloadSha256, jobId: id, state: 'quarantined' } };
    }).immediate();
  }

  /** A durable one-shot marker, recorded BEFORE a trusted worker attempts PR creation.
   * Re-reading a marker is uncertain, not permission to submit again. The caller must enforce
   * current resource-side mutation authority separately; this method does not grant it. It refuses a generation
   * that is stale or revoked, as `fenced`, in the same transaction, so it is safe to call directly. */
  reserveAeepPrAttempt(input: AeepPrIntent): AeepPrAttemptResult {
    const attemptHash = this.aeepPrAttemptHash(input);
    return this.db.transaction((): AeepPrAttemptResult => {
      const row = this.db.prepare<[string, string, string], { dispatch_pr_attempt_hash: string | null; dispatch_pr_binding_hash: string | null; dispatch_task_hash: string | null; dispatch_fence: number | null }>(
        "SELECT dispatch_pr_attempt_hash, dispatch_pr_binding_hash, dispatch_task_hash, dispatch_fence FROM job_ledger WHERE id = ? AND dispatch_key = ? AND dispatch_payload_hash = ? AND state = 'quarantined'",
      ).get(input.jobId, input.dispatchKey, input.payloadSha256);
      if (!row) return 'missing';
      // Same transaction as the write, so no marker can appear for a generation that a revocation already covers.
      if (row.dispatch_task_hash === null || row.dispatch_fence === null || this.fenceStatus(row.dispatch_task_hash, row.dispatch_fence) !== 'ok') return 'fenced';
      if (row.dispatch_pr_attempt_hash !== null && row.dispatch_pr_attempt_hash !== attemptHash) return 'conflict';
      if (row.dispatch_pr_binding_hash !== null) return 'already-bound';
      if (row.dispatch_pr_attempt_hash !== null) return 'uncertain';
      const changed = this.db.prepare('UPDATE job_ledger SET dispatch_pr_attempt_hash = ? WHERE id = ? AND dispatch_pr_attempt_hash IS NULL AND dispatch_pr_binding_hash IS NULL')
        .run(attemptHash, input.jobId).changes;
      return changed === 1 ? 'reserved' : 'uncertain';
    }).immediate();
  }

  /** Current local observation only; the receiver still needs its own resource-side atomic fence. */
  isAeepPrAttemptPending(input: AeepPrIntent): boolean {
    const attemptHash = this.aeepPrAttemptHash(input);
    return this.db.prepare("SELECT 1 FROM job_ledger WHERE id = ? AND dispatch_key = ? AND dispatch_payload_hash = ? AND state = 'quarantined' AND dispatch_pr_attempt_hash = ? AND dispatch_pr_binding_hash IS NULL")
      .get(input.jobId, input.dispatchKey, input.payloadSha256, attemptHash) !== undefined;
  }

  private aeepPrAttemptHash(input: AeepPrIntent): string {
    if (!/^[a-f0-9]{64}$/.test(input.dispatchKey) || !/^[a-f0-9]{64}$/.test(input.payloadSha256) ||
        typeof input.jobId !== 'string' || !input.jobId.trim() || input.jobId.length > 256 ||
        typeof input.repository !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.repository) || input.repository.length > 200 ||
        input.repository.split('/').some(s => s === '.' || s === '..') ||
        !/^[a-f0-9]{40}$/.test(input.baseSha) || !/^[a-f0-9]{40}$/.test(input.headSha) || input.baseSha === input.headSha)
      throw new Error('Invalid PR attempt identity');
    return createHash('sha256').update(JSON.stringify(['aeep-pr-attempt-v1', input.dispatchKey,
      input.payloadSha256, input.jobId, input.repository.toLowerCase(), input.baseSha, input.headSha])).digest('hex');
  }

  /** Internal observation storage only. The trusted caller must independently verify the exact remote PR.
   * The same PR cannot be attached to a second dispatch, and a binding is never overwritten. */
  bindAeepPullRequest(input: AeepPrObservation): AeepPrBindingResult {
    const attemptHash = this.aeepPrAttemptHash(input);
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1)
      throw new Error('Invalid PR observation');
    const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
    const prIdentity = hash(['aeep-pr-identity-v1', input.repository.toLowerCase(), input.pullRequestNumber]);
    const binding = hash(['aeep-pr-binding-v1', input.dispatchKey, input.payloadSha256, input.jobId, prIdentity, input.baseSha, input.headSha]);
    return this.db.transaction((): AeepPrBindingResult => {
      const row = this.db.prepare<[string, string, string], { dispatch_pr_attempt_hash: string | null; dispatch_pr_identity_hash: string | null; dispatch_pr_binding_hash: string | null }>(
        "SELECT dispatch_pr_attempt_hash, dispatch_pr_identity_hash, dispatch_pr_binding_hash FROM job_ledger WHERE id = ? AND dispatch_key = ? AND dispatch_payload_hash = ? AND state = 'quarantined'",
      ).get(input.jobId, input.dispatchKey, input.payloadSha256);
      if (!row) return 'missing';
      if (row.dispatch_pr_attempt_hash !== null && row.dispatch_pr_attempt_hash !== attemptHash) return 'conflict';
      if (row.dispatch_pr_identity_hash !== null || row.dispatch_pr_binding_hash !== null) {
        if (row.dispatch_pr_identity_hash !== prIdentity || row.dispatch_pr_binding_hash !== binding) return 'conflict';
        // The identity hash already commits to this number, so a binding made before the number was stored is filled in here.
        this.db.prepare('UPDATE job_ledger SET dispatch_pr_number = ? WHERE id = ? AND dispatch_pr_number IS NULL').run(input.pullRequestNumber, input.jobId);
        return 'existing';
      }
      if (this.db.prepare('SELECT 1 FROM job_ledger WHERE dispatch_pr_identity_hash = ?').get(prIdentity)) return 'conflict';
      const changed = this.db.prepare('UPDATE job_ledger SET dispatch_pr_identity_hash = ?, dispatch_pr_binding_hash = ?, dispatch_pr_number = ? WHERE id = ? AND dispatch_pr_identity_hash IS NULL AND dispatch_pr_binding_hash IS NULL')
        .run(prIdentity, binding, input.pullRequestNumber, input.jobId).changes;
      if (changed === 1) {
        this.db.prepare('UPDATE job_ledger SET dispatch_pr_bound_clearances = ? WHERE id = ?').run(this.aeepClearanceCount(input.dispatchKey), input.jobId);
        // A claim taken before this bind must not be used to close the key that was just bound. Same transaction. (A claim on a number
        // that another key binds is refused at confirmation, which checks every job's number.)
        this.db.prepare("UPDATE aeep_close_claim SET state = 'voided' WHERE dispatch_key = ? AND state = 'held'").run(input.dispatchKey);
      }
      return changed === 1 ? 'bound' : 'conflict';
    }).immediate();
  }

  private aeepHash(value: unknown): string {
    return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').digest('hex');
  }

  private aeepTaskHash(taskId: string): string {
    if (typeof taskId !== 'string' || !taskId.trim() || taskId !== taskId.trim() || taskId.length > 128) throw new Error('Invalid task identity');
    return this.aeepHash(['aeep-task-v1', taskId]);
  }

  private static checkFence(fence: number): void {
    if (!Number.isSafeInteger(fence) || fence < 1 || fence > AEEP_MAX_FENCE) throw new Error('Invalid fence');
  }

  /** Pure read of the monotonic fence (ADR 0139 Decision 3, "Fence"): `stale` is lower than the highest generation
   * seen, `revoked` is at or below the highest revoked one. Never writes, so a re-read between calls cannot move it. */
  readAeepFence(taskId: string, fence: number): AeepFenceStatus {
    SqliteJobLedger.checkFence(fence);
    return this.fenceStatus(this.aeepTaskHash(taskId), fence);
  }

  private fenceStatus(taskHash: string, fence: number): AeepFenceStatus {
    const row = this.db.prepare<[string], { highest_fence: number; revoked_through: number }>(
      'SELECT highest_fence, revoked_through FROM aeep_fence WHERE task_hash = ?').get(taskHash);
    if (row === undefined) return 'ok';
    if (fence <= row.revoked_through) return 'revoked';
    return fence < row.highest_fence ? 'stale' : 'ok';
  }

  /** Records a grant. It can only raise the highest generation seen. It never lowers it and never clears a
   * revocation, so a late or replayed grant is refused (ADR 0139 Decision 3, "Fence"). AEEP's grants reach it through
   * the authenticated `AeepGrantIntakeCore` (`src/gateway/aeep-grant-intake.ts`), carried by the inbound route
   * (`POST /aeep/v1/gateway/grants`), which is mounted only with the switch on and a host passed. */
  observeAeepGrant(taskId: string, fence: number): AeepFenceStatus {
    SqliteJobLedger.checkFence(fence);
    const taskHash = this.aeepTaskHash(taskId);
    return this.db.transaction((): AeepFenceStatus => {
      const status = this.fenceStatus(taskHash, fence);
      if (status === 'ok') this.raiseFence(taskHash, fence, 0);
      return status;
    }).immediate();
  }

  private raiseFence(taskHash: string, highest: number, revokedThrough: number): void {
    this.db.prepare(`INSERT INTO aeep_fence (task_hash, highest_fence, revoked_through) VALUES (?, ?, ?)
      ON CONFLICT (task_hash) DO UPDATE SET highest_fence = MAX(highest_fence, excluded.highest_fence),
      revoked_through = MAX(revoked_through, excluded.revoked_through)`).run(taskHash, highest, revokedThrough);
  }

  /** The acknowledged revocation write: one immediate transaction that raises the fence, spends the nonce and
   * reads whether an effect for the task at or below generation N may have started. The raise is applied on every authenticated
   * message, because it is monotonic and so repeating it is harmless; the nonce only sets the `replayed` flag. A
   * nonce reused for another task or generation therefore still revokes. The caller must have authenticated the
   * message already. */
  revokeAeepFence(taskId: string, fence: number, nonce: string, nowMs: number): AeepRevocationResult {
    SqliteJobLedger.checkFence(fence);
    if (typeof nonce !== 'string' || !nonce.trim() || nonce.length > 256) throw new Error('Invalid nonce');
    const taskHash = this.aeepTaskHash(taskId);
    return this.db.transaction((): AeepRevocationResult => {
      const nonceHash = this.aeepHash(['aeep-revocation-nonce-v1', nonce]);
      const replay = this.db.prepare('SELECT 1 FROM aeep_revocation_nonce WHERE nonce_hash = ?').get(nonceHash) !== undefined;
      if (!replay) this.db.prepare('INSERT INTO aeep_revocation_nonce (nonce_hash, seen_at_ms) VALUES (?, ?)').run(nonceHash, nowMs);
      this.raiseFence(taskHash, fence, fence);
      // Any started marker for the task at or below the revoked generation counts, whether the gateway's effect row or
      // the one-shot attempt marker: the ledger keeps one dispatch row per task, and only the read-only observer can
      // show the effect did not land.
      const started = this.db.prepare('SELECT 1 FROM aeep_effect WHERE task_hash = ? AND fence <= ?').get(taskHash, fence) !== undefined ||
        this.db.prepare('SELECT 1 FROM job_ledger WHERE dispatch_task_hash = ? AND dispatch_fence <= ? AND dispatch_pr_attempt_hash IS NOT NULL').get(taskHash, fence) !== undefined;
      return { kind: replay ? 'replayed' : 'revoked', effect: started ? 'effect-may-be-in-flight' : 'no-effect-started' };
    }).immediate();
  }

  /** Check the fence, then record "started" (ADR 0139 Decision 3, "Started, then mint"), in one immediate
   * transaction. The fence is copied into the effect row. Nothing is recorded when the fence is refused. */
  startAeepPrEffect(input: AeepPrIntent, taskId: string, fence: number, nowMs: number): AeepEffectStartResult {
    SqliteJobLedger.checkFence(fence);
    const taskHash = this.aeepTaskHash(taskId);
    return this.db.transaction((): AeepEffectStartResult => {
      const row = this.db.prepare<[string, string], { dispatch_fence: number | null; dispatch_task_hash: string | null }>(
        'SELECT dispatch_fence, dispatch_task_hash FROM job_ledger WHERE id = ? AND dispatch_key = ?').get(input.jobId, input.dispatchKey);
      if (!row || row.dispatch_fence !== fence || row.dispatch_task_hash !== taskHash ||
          input.dispatchKey !== this.aeepHash(['aeep-dispatch-v1', taskId, fence])) return 'missing';
      if (this.fenceStatus(taskHash, fence) !== 'ok') return 'fenced';
      const reservation = this.reserveAeepPrAttempt(input);
      if (reservation !== 'reserved') return reservation;
      this.raiseFence(taskHash, fence, 0);
      this.db.prepare('INSERT INTO aeep_effect (dispatch_key, task_hash, fence, job_id, started_at_ms) VALUES (?, ?, ?, ?, ?)')
        .run(input.dispatchKey, taskHash, fence, input.jobId, nowMs);
      return 'started';
    }).immediate();
  }

  /** Marks the gateway's calls as ended. It does not say the effect failed or landed: the outcome stays unresolved. */
  endAeepPrEffect(dispatchKey: string, nowMs: number, reason: AeepEffectEndReason): void {
    this.db.prepare('UPDATE aeep_effect SET ended_at_ms = ?, end_reason = ? WHERE dispatch_key = ? AND ended_at_ms IS NULL')
      .run(nowMs, reason, dispatchKey);
  }

  /** Test and inspection read: the fence copied into the effect row, with how it ended. */
  readAeepEffect(dispatchKey: string): { fence: number; startedAtMs: number; endedAtMs?: number; endReason?: AeepEffectEndReason } | undefined {
    const row = this.db.prepare<[string], { fence: number; started_at_ms: number; ended_at_ms: number | null; end_reason: AeepEffectEndReason | null }>(
      'SELECT fence, started_at_ms, ended_at_ms, end_reason FROM aeep_effect WHERE dispatch_key = ?').get(dispatchKey);
    return row === undefined ? undefined : { fence: row.fence, startedAtMs: row.started_at_ms,
      ...(row.ended_at_ms === null ? {} : { endedAtMs: row.ended_at_ms }), ...(row.end_reason === null ? {} : { endReason: row.end_reason }) };
  }

  /** No ticket payload or internal error text is returned. */
  lookupAeepDispatch(key: string): AeepDispatchReceipt | undefined {
    return this.readAeepReceipt('dispatch_key', key);
  }

  statusAeepDispatch(jobId: string): AeepDispatchReceipt | undefined {
    return this.readAeepReceipt('id', jobId);
  }

  private readAeepReceipt(column: 'dispatch_key' | 'id', value: string): AeepDispatchReceipt | undefined {
    const row = this.db.prepare<[string], { id: string; dispatch_key: string; dispatch_payload_hash: string; state: JobState; dispatch_pr_number: number | null;
      dispatch_fence: number | null; dispatch_pr_attempt_hash: string | null; dispatch_pr_binding_hash: string | null; revoked_through: number | null;
      effect_key: string | null; outcome: AeepSettlementOutcome | null; settled_at_ms: number | null }>(
      `SELECT j.id, j.dispatch_key, j.dispatch_payload_hash, j.state, j.dispatch_pr_number, j.dispatch_fence, j.dispatch_pr_attempt_hash,
              j.dispatch_pr_binding_hash, f.revoked_through, e.dispatch_key AS effect_key, s.outcome, s.settled_at_ms
       FROM job_ledger j LEFT JOIN aeep_fence f ON f.task_hash = j.dispatch_task_hash LEFT JOIN aeep_effect e ON e.dispatch_key = j.dispatch_key
       LEFT JOIN aeep_settlement s ON s.dispatch_key = j.dispatch_key WHERE j.${column} = ? AND j.dispatch_key IS NOT NULL`,
    ).get(value);
    if (row === undefined) return undefined;
    const revoked = row.revoked_through !== null && row.dispatch_fence !== null && row.dispatch_fence <= row.revoked_through;
    const started = row.dispatch_pr_attempt_hash !== null || row.effect_key !== null;
    const view = row.outcome === null || row.settled_at_ms === null ? undefined : this.aeepHoldView(row.dispatch_key, { outcome: row.outcome, settled_at_ms: row.settled_at_ms });
    // A binding or later evidence of a pull request contradicts an evidence settlement, so it reads as landed. An operator's
    // clearance stands until evidence written after it brings the hold back.
    const revokedEffect: AeepRevokedEffect | undefined = !revoked || !started ? undefined
      : view !== undefined && view.clearances > 0 ? (view.restored ? 'landed-after-settlement' : 'cleared-by-operator')
        : row.dispatch_pr_binding_hash !== null ? 'landed-and-bound'
          : view?.restored === true ? 'landed-after-settlement' : row.outcome ?? 'effect-may-be-in-flight';
    return { dispatchKey: row.dispatch_key, payloadSha256: row.dispatch_payload_hash, jobId: row.id, state: row.state,
      ...(row.dispatch_pr_number === null ? {} : { pullRequestNumber: row.dispatch_pr_number }),
      ...(revokedEffect === undefined ? {} : { revokedEffect }) };
  }

  /** The repair job's closing record for a revoked key (issue #105). The first record for a pull request stands; every later
   * close of the same pull request goes to `aeep_repair_reclose`, so its time is kept too. No reopen is checked for here: the
   * job closes only a pull request its listing shows open, so in practice a later close follows a reopen. It settles
   * nothing alone: a listing of the whole head, taken after the latest close, must show the pull request still closed (`settleAeepEffect`). */
  recordAeepRepairClose(key: string, pullRequestNumber: number, listedAtMs: number, closedAtMs: number): AeepRepairCloseResult {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 ||
        !Number.isSafeInteger(listedAtMs) || !Number.isSafeInteger(closedAtMs) || closedAtMs < listedAtMs) throw new Error('Invalid repair close record');
    return this.db.transaction((): AeepRepairCloseResult => {
      const first = this.db.prepare('INSERT OR IGNORE INTO aeep_repair_close (dispatch_key, pull_request_number, listed_at_ms, closed_at_ms) VALUES (?, ?, ?, ?)')
        .run(key, pullRequestNumber, listedAtMs, closedAtMs);
      if (first.changes === 0) {
        this.db.prepare('INSERT INTO aeep_repair_reclose (dispatch_key, pull_request_number, listed_at_ms, closed_at_ms) VALUES (?, ?, ?, ?)')
          .run(key, pullRequestNumber, listedAtMs, closedAtMs);
      }
      // The repair job closes only the gateway's own pull request on this key, so its close proves that "did not land" was wrong.
      // After an operator clearance a close is no news: the job's own listing showed the pull request open first (`recordAeepOpenObservation`).
      const settled = this.db.prepare<[string], { outcome: AeepSettlementOutcome; settled_at_ms: number; job_id: string }>(
        'SELECT s.outcome, s.settled_at_ms, j.id AS job_id FROM aeep_settlement s JOIN job_ledger j ON j.dispatch_key = s.dispatch_key WHERE s.dispatch_key = ?').get(key);
      if (settled?.outcome !== 'did-not-land') return { kind: 'recorded' };
      const view = this.aeepHoldView(key, settled);
      if (view.clearances > 0) return { kind: 'recorded' };
      this.recordAeepContradiction(key, 'repair', closedAtMs, closedAtMs, view);
      return { kind: 'contradicts-settlement', outcome: settled.outcome, jobId: settled.job_id };
    }).immediate();
  }

  /** Writes one row per return of the hold: none while the hold already stands again, so a repeat adds nothing. Called inside the caller's transaction. */
  private recordAeepContradiction(key: string, source: AeepContradictionSource, seenAtMs: number, nowMs: number, view: AeepHoldView): void {
    if (view.restored) return;
    this.db.prepare('INSERT INTO aeep_settlement_contradiction (dispatch_key, source, seen_at_ms, recorded_at_ms, cleared_before) VALUES (?, ?, ?, ?, ?)')
      .run(key, source, seenAtMs, nowMs, view.clearances);
  }

  /** How many clearances stand on the key now, read inside the caller's transaction: the rows in `aeep_hold_clearance`, plus
   * one for a direct operator settlement. The same count `aeepHoldView` gives, without needing the settlement row first. */
  private aeepClearanceCount(key: string): number {
    const later = this.db.prepare<[string], { n: number }>('SELECT COUNT(*) AS n FROM aeep_hold_clearance WHERE dispatch_key = ?').get(key)?.n ?? 0;
    const direct = this.db.prepare("SELECT 1 FROM aeep_settlement WHERE dispatch_key = ? AND outcome = 'cleared-by-operator'").get(key) !== undefined ? 1 : 0;
    return later + direct;
  }

  /** Read inside the caller's transaction. A direct operator settlement counts as the first clearance. */
  private aeepHoldView(key: string, settled: { outcome: AeepSettlementOutcome; settled_at_ms: number }): AeepHoldView {
    const later = this.db.prepare<[string], { n: number; at: number | null }>('SELECT COUNT(*) AS n, MAX(cleared_at_ms) AS at FROM aeep_hold_clearance WHERE dispatch_key = ?').get(key);
    const direct = settled.outcome === 'cleared-by-operator' ? 1 : 0;
    const clearances = (later?.n ?? 0) + direct;
    const clearedAtMs = later?.at ?? (direct === 1 ? settled.settled_at_ms : undefined);
    const restored = this.db.prepare('SELECT 1 FROM aeep_settlement_contradiction WHERE dispatch_key = ? AND cleared_before = ?').get(key, clearances) !== undefined;
    return { clearances, ...(clearedAtMs === undefined ? {} : { clearedAtMs }), restored };
  }

  /** Classifies evidence on a key that is already settled, and writes a contradiction when it brings the hold back.
   * The answer names the outcome that stands: `cleared-by-operator` once a person has cleared the hold. */
  private classifyAeepLaterEvidence(key: string, jobId: string, boundNumber: number | null, settled: { outcome: AeepSettlementOutcome; evidence_at_ms: number; settled_at_ms: number },
    evidence: Pick<AeepSettlementEvidence, 'observedAtMs' | 'pullRequests'>, source: AeepContradictionSource, nowMs: number): AeepLaterEvidenceResult {
    const view = this.aeepHoldView(key, settled);
    const standing: AeepSettlementOutcome = view.clearances > 0 ? 'cleared-by-operator' : settled.outcome;
    if (!this.contradictsAeepSettlement(key, settled, view, boundNumber, evidence)) return { kind: 'already-settled', outcome: standing };
    this.recordAeepContradiction(key, source, evidence.observedAtMs, nowMs, view);
    return { kind: 'contradicts-settlement', outcome: standing, jobId };
  }

  /**
   * The repair job's own listing showed this pull request open on the key's head, at `seenAtMs` (the time before the
   * listing began). Called for every such pull request on a revoked key before the job closes or flags anything, so a
   * re-close cannot hide a reopen. On a settled key it is classified like a later list of the head (it lists one open
   * pull request, so it can only contradict, never settle); on a key that is not settled it writes nothing.
   */
  recordAeepOpenObservation(key: string, pullRequestNumber: number, seenAtMs: number, nowMs: number): AeepOpenObservationResult {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 ||
        !Number.isSafeInteger(seenAtMs) || !Number.isSafeInteger(nowMs) || seenAtMs > nowMs) throw new Error('Invalid open observation');
    return this.db.transaction((): AeepOpenObservationResult => {
      const settled = this.db.prepare<[string], { outcome: AeepSettlementOutcome; evidence_at_ms: number; settled_at_ms: number; job_id: string; dispatch_pr_number: number | null }>(
        `SELECT s.outcome, s.evidence_at_ms, s.settled_at_ms, j.id AS job_id, j.dispatch_pr_number
         FROM aeep_settlement s JOIN job_ledger j ON j.dispatch_key = s.dispatch_key WHERE s.dispatch_key = ?`).get(key);
      if (settled === undefined) return { kind: 'not-settled' };
      return this.classifyAeepLaterEvidence(key, settled.job_id, settled.dispatch_pr_number, settled,
        { observedAtMs: seenAtMs, pullRequests: [{ number: pullRequestNumber, open: true }] }, 'repair-listing', nowMs);
    }).immediate();
  }

  /** The hold a revoked, started attempt leaves, read inside the caller's transaction. */
  private aeepHold(row: { dispatch_task_hash: string | null; dispatch_fence: number | null; dispatch_pr_attempt_hash: string | null; started_at_ms: number | null }):
    'not-revoked' | 'nothing-started' | undefined {
    if (row.dispatch_task_hash === null || row.dispatch_fence === null || this.fenceStatus(row.dispatch_task_hash, row.dispatch_fence) !== 'revoked') return 'not-revoked';
    if (row.dispatch_pr_attempt_hash === null && row.started_at_ms === null) return 'nothing-started';
    return undefined;
  }

  /**
   * Settles a reassignment hold from evidence, in one immediate transaction (issue #105). The key must be revoked, an
   * attempt must have started, nothing may be bound, and the gateway's calls must have ended. The evidence must have
   * been taken at least `quietMs` after the end, whatever the end reason: a request the gateway stopped waiting for may
   * still be answered, and a list read straight after a write can lag behind it. The first settlement stands.
   */
  settleAeepEffect(key: string, evidence: AeepSettlementEvidence, nowMs: number, quietMs: number): AeepSettlementResult {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(quietMs) || quietMs < 0 || evidence?.source !== 'observer' ||
        !Number.isSafeInteger(evidence.observedAtMs) || evidence.observedAtMs > nowMs || !Array.isArray(evidence.pullRequests) ||
        evidence.pullRequests.some(p => !Number.isSafeInteger(p?.number) || p.number < 1 || typeof p.open !== 'boolean'))
      throw new Error('Invalid settlement');
    const refuse = (reason: AeepSettlementRefusal): AeepSettlementResult => ({ kind: 'refused', reason });
    return this.db.transaction((): AeepSettlementResult => {
      const settled = this.db.prepare<[string], { outcome: AeepSettlementOutcome; evidence_at_ms: number; settled_at_ms: number }>(
        'SELECT outcome, evidence_at_ms, settled_at_ms FROM aeep_settlement WHERE dispatch_key = ?').get(key);
      const row = this.db.prepare<[string], { id: string; dispatch_task_hash: string | null; dispatch_fence: number | null; dispatch_pr_attempt_hash: string | null;
        dispatch_pr_binding_hash: string | null; dispatch_pr_number: number | null; started_at_ms: number | null; ended_at_ms: number | null; end_reason: AeepEffectEndReason | null }>(
        `SELECT j.id, j.dispatch_task_hash, j.dispatch_fence, j.dispatch_pr_attempt_hash, j.dispatch_pr_binding_hash, j.dispatch_pr_number, e.started_at_ms, e.ended_at_ms, e.end_reason
         FROM job_ledger j LEFT JOIN aeep_effect e ON e.dispatch_key = j.dispatch_key WHERE j.dispatch_key = ?`).get(key);
      if (row === undefined) return refuse('unknown-key');
      if (settled !== undefined) return this.classifyAeepLaterEvidence(key, row.id, row.dispatch_pr_number, settled, evidence, 'observer', nowMs);
      const hold = this.aeepHold(row);
      if (hold !== undefined) return refuse(hold);
      if (row.dispatch_pr_binding_hash !== null) return refuse('bound');
      // A marker with no effect row has no start or end time, so no evidence can be dated after it: only a person settles it.
      if (row.started_at_ms === null || row.ended_at_ms === null) return refuse('in-flight');
      const earliest = row.ended_at_ms + quietMs;
      if (evidence.observedAtMs < earliest) return refuse('evidence-too-early');
      if (evidence.pullRequests.some(p => p.open)) return refuse('pull-request-open');
      const closedByRepair = this.db.prepare<[string, number], { n: number }>('SELECT COUNT(*) AS n FROM aeep_repair_close WHERE dispatch_key = ? AND pull_request_number = ?');
      if (evidence.pullRequests.some(p => closedByRepair.get(key, p.number)?.n !== 1)) return refuse('closed-elsewhere');
      const listed = new Set(evidence.pullRequests.map(p => p.number));
      const recorded = this.db.prepare<[string], { pull_request_number: number }>('SELECT pull_request_number FROM aeep_repair_close WHERE dispatch_key = ?').all(key);
      if (recorded.some(r => !listed.has(r.pull_request_number))) return refuse('list-incomplete');
      // The latest close on the key, the first records and the later closes together: a listing taken between two closes cannot show what followed the second.
      const latestClose = this.db.prepare<[string, string], { closed_at_ms: number | null }>(
        'SELECT MAX(closed_at_ms) AS closed_at_ms FROM (SELECT closed_at_ms FROM aeep_repair_close WHERE dispatch_key = ? UNION ALL SELECT closed_at_ms FROM aeep_repair_reclose WHERE dispatch_key = ?)').get(key, key);
      if (latestClose?.closed_at_ms != null && evidence.observedAtMs < latestClose.closed_at_ms) return refuse('listed-before-close');
      if (evidence.pullRequests.length === 0 && row.end_reason === 'completed') return refuse('contradicts-completed-effect');
      const outcome: AeepSettlementOutcome = evidence.pullRequests.length === 0 ? 'did-not-land' : 'closed-by-repair';
      this.db.prepare("INSERT INTO aeep_settlement (dispatch_key, outcome, evidence, evidence_at_ms, settled_at_ms, operator, reason) VALUES (?, ?, 'observer', ?, ?, NULL, NULL)")
        .run(key, outcome, evidence.observedAtMs, nowMs);
      return { kind: 'settled', outcome };
    }).immediate();
  }

  /** Whether later evidence contradicts a settlement. Any pull request on the head contradicts `did-not-land`, whenever
   * it was listed; an open one, or one the repair job did not close, contradicts `closed-by-repair` only when listed at
   * or after that settlement's own list. Once a person has cleared the hold, only an open pull request listed after the
   * latest clearance contradicts it: the closed ones and anything listed earlier were there for the person to see. The
   * pull request bound to the key is left out only when a clearance was made after the binding (more clearances stand now
   * than when it was bound), because then the person saw it bound and kept it. One bound after the latest clearance was
   * not there for the person to see, so an open listing of it brings the hold back like any other. */
  private contradictsAeepSettlement(key: string, settled: { outcome: AeepSettlementOutcome; evidence_at_ms: number }, view: AeepHoldView, boundNumber: number | null,
    evidence: Pick<AeepSettlementEvidence, 'observedAtMs' | 'pullRequests'>): boolean {
    if (view.clearedAtMs !== undefined) {
      const boundBefore = this.db.prepare<[string], { n: number | null }>('SELECT dispatch_pr_bound_clearances AS n FROM job_ledger WHERE dispatch_key = ?').get(key)?.n ?? 0;
      const keptBound = boundNumber !== null && view.clearances > boundBefore;
      return evidence.observedAtMs > view.clearedAtMs && evidence.pullRequests.some(p => p.open && !(keptBound && p.number === boundNumber));
    }
    if (settled.outcome === 'did-not-land') return evidence.pullRequests.length > 0;
    if (settled.outcome !== 'closed-by-repair' || evidence.observedAtMs < settled.evidence_at_ms) return false;
    const closedByRepair = this.db.prepare<[string, number], { n: number }>('SELECT COUNT(*) AS n FROM aeep_repair_close WHERE dispatch_key = ? AND pull_request_number = ?');
    return evidence.pullRequests.some(p => p.open || closedByRepair.get(key, p.number)?.n !== 1);
  }

  /**
   * An operator clears a reassignment hold, with who and why, in one immediate transaction (issue #105). The caller must
   * have authenticated the operator. Refused while the gateway's calls are open and younger than `windowMs`, because
   * they may still be running; an open row older than that belongs to a process that stopped. The first settlement stands:
   * when a binding or contradicting evidence brought the hold back after an evidence settlement, the clearance goes to
   * `aeep_hold_clearance` beside it, so the evidence record is kept and the person's decision is recorded separately.
   * An open pull request listed after a clearance brings the hold back again, and a person may then clear it again.
   */
  clearAeepHold(jobId: string, operator: string, reason: string, nowMs: number, windowMs: number): AeepHoldClearResult {
    if (typeof jobId !== 'string' || !jobId.trim() || jobId.length > 256 || typeof operator !== 'string' || !AEEP_OPERATOR_ID.test(operator) ||
        typeof reason !== 'string' || !reason.trim() || reason.length > MAX_CLEAR_REASON_CHARS || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(windowMs) || windowMs < 0)
      throw new Error('Invalid hold clearance');
    return this.db.transaction((): AeepHoldClearResult => {
      const row = this.db.prepare<[string], { dispatch_key: string; dispatch_task_hash: string | null; dispatch_fence: number | null; dispatch_pr_attempt_hash: string | null;
        dispatch_pr_binding_hash: string | null; started_at_ms: number | null; ended_at_ms: number | null }>(
        `SELECT j.dispatch_key, j.dispatch_task_hash, j.dispatch_fence, j.dispatch_pr_attempt_hash, j.dispatch_pr_binding_hash, e.started_at_ms, e.ended_at_ms
         FROM job_ledger j LEFT JOIN aeep_effect e ON e.dispatch_key = j.dispatch_key WHERE j.id = ? AND j.dispatch_key IS NOT NULL`).get(jobId);
      if (row === undefined) return { kind: 'refused', reason: 'unknown-job' };
      const settled = this.db.prepare<[string], { outcome: AeepSettlementOutcome; settled_at_ms: number }>('SELECT outcome, settled_at_ms FROM aeep_settlement WHERE dispatch_key = ?').get(row.dispatch_key);
      if (settled !== undefined) {
        const view = this.aeepHoldView(row.dispatch_key, settled);
        // After a clearance only evidence written since then brings the hold back; before one, a binding does too.
        if (view.clearances > 0 && !view.restored) return { kind: 'already-settled', outcome: 'cleared-by-operator' };
        if (view.clearances === 0 && row.dispatch_pr_binding_hash === null && !view.restored) return { kind: 'already-settled', outcome: settled.outcome };
      }
      const hold = this.aeepHold(row);
      if (hold !== undefined) return { kind: 'refused', reason: hold };
      if (row.started_at_ms !== null && row.ended_at_ms === null && !(nowMs - row.started_at_ms >= windowMs)) return { kind: 'refused', reason: 'in-flight' };
      const masked = redactGateText(reason.trim()).slice(0, MAX_CLEAR_REASON_CHARS);
      if (settled === undefined) {
        this.db.prepare("INSERT INTO aeep_settlement (dispatch_key, outcome, evidence, evidence_at_ms, settled_at_ms, operator, reason) VALUES (?, 'cleared-by-operator', 'operator', ?, ?, ?, ?)")
          .run(row.dispatch_key, nowMs, nowMs, operator, masked);
      } else {
        this.db.prepare('INSERT INTO aeep_hold_clearance (dispatch_key, operator, reason, cleared_at_ms) VALUES (?, ?, ?, ?)').run(row.dispatch_key, operator, masked, nowMs);
      }
      return { kind: 'cleared', dispatchKey: row.dispatch_key, clearedAtMs: nowMs };
    }).immediate();
  }

  /** Inspection read of a settled hold: the outcome, its evidence and, for an operator clearance, who and why. */
  readAeepSettlement(key: string): AeepSettlementRecord | undefined {
    const row = this.db.prepare<[string], { outcome: AeepSettlementOutcome; evidence: AeepSettlementRecord['evidence']; evidence_at_ms: number; settled_at_ms: number;
      operator: string | null; reason: string | null }>(
      'SELECT outcome, evidence, evidence_at_ms, settled_at_ms, operator, reason FROM aeep_settlement WHERE dispatch_key = ?').get(key);
    if (row === undefined) return undefined;
    const contradictions = this.db.prepare<[string], { source: AeepContradictionSource; seenAtMs: number }>(
      'SELECT source, seen_at_ms AS seenAtMs FROM aeep_settlement_contradiction WHERE dispatch_key = ? ORDER BY id').all(key);
    const clearances = this.db.prepare<[string], { operator: string; reason: string; clearedAtMs: number }>(
      'SELECT operator, reason, cleared_at_ms AS clearedAtMs FROM aeep_hold_clearance WHERE dispatch_key = ? ORDER BY id').all(key);
    const [contradiction, ...laterContradictions] = contradictions;
    const [clearance, ...laterClearances] = clearances;
    return { outcome: row.outcome, evidence: row.evidence, evidenceAtMs: row.evidence_at_ms, settledAtMs: row.settled_at_ms,
      ...(row.operator === null ? {} : { operator: row.operator }), ...(row.reason === null ? {} : { reason: row.reason }),
      ...(contradiction === undefined ? {} : { contradiction: { ...contradiction } }), ...(clearance === undefined ? {} : { clearance: { ...clearance } }),
      ...(laterContradictions.length === 0 ? {} : { laterContradictions }), ...(laterClearances.length === 0 ? {} : { laterClearances }) };
  }

  /**
   * The repair job's view of every dispatch (ADR 0139). `bound` once the observer recorded a pull request; `revoked`
   * when the fence was revoked at or above the key's generation (a number stays attached, so a person decides);
   * `started` while the gateway's calls are open; otherwise `unresolved`. `sinceMs` is the original start time of
   * the effect and never moves when the key turns `unresolved`. A key with no effect row has no start time.
   */
  listAeepRepairJobs(): AeepRepairJobRow[] {
    const rows = this.db.prepare<[], { dispatch_key: string; dispatch_fence: number; dispatch_pr_attempt_hash: string | null;
      dispatch_pr_binding_hash: string | null; dispatch_pr_number: number | null; revoked_through: number | null;
      started_at_ms: number | null; ended_at_ms: number | null; close_claim_open: number }>(
      `SELECT j.dispatch_key, j.dispatch_fence, j.dispatch_pr_attempt_hash, j.dispatch_pr_binding_hash, j.dispatch_pr_number,
              f.revoked_through, e.started_at_ms, e.ended_at_ms,
              EXISTS (SELECT 1 FROM aeep_close_claim c WHERE c.dispatch_key = j.dispatch_key AND c.state IN ('unconfirmed', 'closing')) AS close_claim_open
       FROM job_ledger j LEFT JOIN aeep_fence f ON f.task_hash = j.dispatch_task_hash
       LEFT JOIN aeep_effect e ON e.dispatch_key = j.dispatch_key WHERE j.dispatch_key IS NOT NULL`).all();
    return rows.flatMap((row): AeepRepairJobRow[] => {
      const revoked = row.revoked_through !== null && row.dispatch_fence <= row.revoked_through;
      // A key nobody has tried to open a pull request for cannot have a stray one.
      if (row.dispatch_pr_attempt_hash === null && row.dispatch_pr_binding_hash === null && !revoked) return [];
      const state: AeepRepairJobRow['state'] = revoked ? 'revoked' : row.dispatch_pr_binding_hash !== null ? 'bound'
        : row.started_at_ms !== null && row.ended_at_ms === null ? 'started' : 'unresolved';
      return [{ key: row.dispatch_key, state, ...(row.dispatch_pr_number === null ? {} : { boundPullRequestNumber: row.dispatch_pr_number }),
        ...(row.started_at_ms === null ? {} : { sinceMs: row.started_at_ms }),
        ...(row.close_claim_open === 1 ? { closeClaimOpen: true as const } : {}) }];
    });
  }


  /**
   * The atomic close claim (ADR 0139, Decision 6). In one immediate transaction it checks that the key has an attempt, is
   * not bound, is not revoked, is `unresolved` (its effect has ended) for at least `windowMs` since it started, that
   * the pull request number is not bound to any job, and that no live or unconfirmed claim exists; then it records the
   * claim with the next generation for the key. Only the holder of that generation may confirm, complete or release it.
   * A `held` claim older than `leaseMs` is dead (the holder crashed or was abandoned) and may be taken over; the takeover voids every other `held` row for the key. A `closing` claim is never taken over (see `beginAeepClose`). A key is
   * claimed per pull request, so two strays on one key are closed one after the other, never at the same time.
   * `nowMs` must come from the same clock as the effect's start time.
   */
  claimAeepClose(key: string, pullRequestNumber: number, nowMs: number, windowMs: number, leaseMs: number): AeepCloseClaimResult {
    if (!/^[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 || !Number.isFinite(nowMs) ||
        !Number.isFinite(windowMs) || windowMs < 0 || !Number.isFinite(leaseMs) || leaseMs < 1)
      throw new Error('Invalid close claim');
    const refuse = (reason: AeepCloseClaimRefusal): AeepCloseClaimResult => ({ kind: 'refused', reason });
    return this.db.transaction((): AeepCloseClaimResult => {
      const row = this.db.prepare<[string], { dispatch_task_hash: string | null; dispatch_fence: number | null; dispatch_pr_attempt_hash: string | null;
        dispatch_pr_binding_hash: string | null; started_at_ms: number | null; ended_at_ms: number | null }>(
        `SELECT j.dispatch_task_hash, j.dispatch_fence, j.dispatch_pr_attempt_hash, j.dispatch_pr_binding_hash, e.started_at_ms, e.ended_at_ms
         FROM job_ledger j LEFT JOIN aeep_effect e ON e.dispatch_key = j.dispatch_key WHERE j.dispatch_key = ?`).get(key);
      if (row === undefined || row.dispatch_pr_attempt_hash === null) return refuse('unknown-key');
      if (row.dispatch_pr_binding_hash !== null) return refuse('bound');
      if (row.dispatch_task_hash !== null && row.dispatch_fence !== null && this.fenceStatus(row.dispatch_task_hash, row.dispatch_fence) === 'revoked') return refuse('revoked');
      if (row.started_at_ms === null || row.ended_at_ms === null) return refuse('in-flight');
      if (!(nowMs - row.started_at_ms >= windowMs)) return refuse('within-window');
      if (this.db.prepare('SELECT 1 FROM job_ledger WHERE dispatch_pr_number = ?').get(pullRequestNumber) !== undefined) return refuse('number-bound-elsewhere');
      const claims = this.db.prepare<[string], { pull_request_number: number; generation: number; state: AeepCloseClaimState; claimed_at_ms: number }>(
        'SELECT pull_request_number, generation, state, claimed_at_ms FROM aeep_close_claim WHERE dispatch_key = ?').all(key);
      // A `closing` claim is one whose close request may have been sent. Inside its lease it is as live as a `held` one. Past
      // its lease the holder crashed or lost its answer after sending, so it counts as `unconfirmed` and is never taken over.
      if (claims.some(c => (c.state === 'held' || c.state === 'closing') && nowMs - c.claimed_at_ms < leaseMs)) return refuse('live-claim');
      if (claims.some(c => (c.state === 'unconfirmed' || c.state === 'closing') && c.pull_request_number === pullRequestNumber)) return refuse('unconfirmed');
      // A takeover: every other `held` row for this key is stale (the live-claim check above found none inside its lease). Void
      // them in this transaction, so a holder replaced on one pull request is refused on every pull request.
      this.db.prepare("UPDATE aeep_close_claim SET state = 'voided' WHERE dispatch_key = ? AND state = 'held' AND pull_request_number <> ?").run(key, pullRequestNumber);
      const generation = claims.reduce((highest, c) => Math.max(highest, c.generation), 0) + 1;
      this.db.prepare(`INSERT INTO aeep_close_claim (dispatch_key, pull_request_number, generation, state, claimed_at_ms, settled_at_ms) VALUES (?, ?, ?, 'held', ?, NULL)
        ON CONFLICT (dispatch_key, pull_request_number) DO UPDATE SET generation = excluded.generation, state = 'held', claimed_at_ms = excluded.claimed_at_ms, settled_at_ms = NULL`)
        .run(key, pullRequestNumber, generation, nowMs);
      return { kind: 'claimed', claim: { key, pullRequestNumber, generation } };
    }).immediate();
  }

  /**
   * Asked immediately before the close request, and it moves the claim from `held` to `closing` in the same transaction. True
   * only while this exact claim is still `held` and inside its lease, the key is still unbound and the number is not bound to
   * any job. A bind after the claim voids it, so this answers false. After a true answer the close request may be sent, so a
   * claim that is not settled (a crash, or a failed write) stays `closing`: it is never taken over, and only a person clears it.
   */
  beginAeepClose(claim: AeepCloseClaimHandle, nowMs: number, leaseMs: number): boolean {
    return this.db.transaction((): boolean => {
      const row = this.db.prepare<[string, number], { generation: number; state: AeepCloseClaimState; claimed_at_ms: number }>(
        'SELECT generation, state, claimed_at_ms FROM aeep_close_claim WHERE dispatch_key = ? AND pull_request_number = ?').get(claim.key, claim.pullRequestNumber);
      if (row === undefined || row.generation !== claim.generation || row.state !== 'held' || !(nowMs - row.claimed_at_ms < leaseMs)) return false;
      if (this.db.prepare('SELECT 1 FROM job_ledger WHERE dispatch_key = ? AND dispatch_pr_binding_hash IS NOT NULL').get(claim.key) !== undefined) return false;
      if (this.db.prepare('SELECT 1 FROM job_ledger WHERE dispatch_pr_number = ?').get(claim.pullRequestNumber) !== undefined) return false;
      return this.db.prepare("UPDATE aeep_close_claim SET state = 'closing' WHERE dispatch_key = ? AND pull_request_number = ? AND generation = ? AND state = 'held'")
        .run(claim.key, claim.pullRequestNumber, claim.generation).changes === 1;
    }).immediate();
  }

  private settleAeepCloseClaim(claim: AeepCloseClaimHandle, state: 'completed' | 'released' | 'unconfirmed', nowMs: number): boolean {
    return this.db.prepare("UPDATE aeep_close_claim SET state = ?, settled_at_ms = ? WHERE dispatch_key = ? AND pull_request_number = ? AND generation = ? AND state IN ('held', 'closing')")
      .run(state, nowMs, claim.key, claim.pullRequestNumber, claim.generation).changes === 1;
  }

  /** The close was made. Only the holder of the current generation, while the claim is `held` or `closing`, can complete it. */
  completeAeepCloseClaim(claim: AeepCloseClaimHandle, nowMs: number): boolean { return this.settleAeepCloseClaim(claim, 'completed', nowMs); }

  /** Nothing was closed (the provider refused, nothing was sent, or the claim was not begun), so the key may be claimed again. */
  releaseAeepCloseClaim(claim: AeepCloseClaimHandle, nowMs: number): boolean { return this.settleAeepCloseClaim(claim, 'released', nowMs); }

  /** The close was asked for and the answer was lost, so it may have happened. No new claim is granted for this pull request. */
  markAeepCloseUnconfirmed(claim: AeepCloseClaimHandle, nowMs: number): boolean { return this.settleAeepCloseClaim(claim, 'unconfirmed', nowMs); }

  /**
   * Deletes spent revocation nonces first seen more than `retainMs` before `nowMs`, oldest first, at most `limit` per call.
   * A nonce first seen at or after `nowMs - retainMs` is never deleted, so a replay inside the retention window still
   * reads as a replay. The caller picks `retainMs`; it must cover the longest time a message carrying the nonce can still
   * be accepted (twice the message-age limit: a message may be accepted up to one limit before its issue time and replayed
   * up to one limit after it). `nowMs` is the injected clock. Returns how many rows it deleted.
   */
  pruneAeepRevocationNonces(nowMs: number, retainMs: number, limit: number): number {
    SqliteJobLedger.checkPrune(nowMs, retainMs, limit);
    return this.db.prepare(`DELETE FROM aeep_revocation_nonce WHERE nonce_hash IN (
      SELECT nonce_hash FROM aeep_revocation_nonce WHERE seen_at_ms < ? ORDER BY seen_at_ms LIMIT ?)`).run(nowMs - retainMs, limit).changes;
  }

  /**
   * Deletes close claims in a final state (`completed`, `released` or `voided`) settled more than `retainMs` before `nowMs`
   * (a `voided` row has no settle time, so its claim time counts), oldest first, at most `limit` per call. A `held`,
   * `closing` or `unconfirmed` claim is never deleted: `held` and `closing` may still be in use, and `unconfirmed` (and a
   * `closing` one past its lease) blocks a second close of that pull request until a person deals with it. A claim is
   * re-claimable once final, so deleting one changes no decision; it only restarts the key's generation counter, which
   * is safe because a holder cannot outlive the lease, far shorter than any retention the caller passes.
   */
  pruneAeepCloseClaims(nowMs: number, retainMs: number, limit: number): number {
    SqliteJobLedger.checkPrune(nowMs, retainMs, limit);
    return this.db.prepare(`DELETE FROM aeep_close_claim WHERE rowid IN (
      SELECT rowid FROM aeep_close_claim WHERE state IN ('completed', 'released', 'voided') AND COALESCE(settled_at_ms, claimed_at_ms) < ?
      ORDER BY COALESCE(settled_at_ms, claimed_at_ms) LIMIT ?)`).run(nowMs - retainMs, limit).changes;
  }

  private static checkPrune(nowMs: number, retainMs: number, limit: number): void {
    if (!Number.isFinite(nowMs) || !Number.isFinite(retainMs) || retainMs < 1 || !Number.isSafeInteger(limit) || limit < 1)
      throw new Error('Invalid prune request');
  }

  /** Test and inspection count of the spent nonces. */
  countAeepRevocationNonces(): number {
    return (this.db.prepare<[], { n: number }>('SELECT COUNT(*) AS n FROM aeep_revocation_nonce').get() as { n: number }).n;
  }

  /** Test and inspection read of one claim row. */
  readAeepCloseClaim(key: string, pullRequestNumber: number): { generation: number; state: AeepCloseClaimState; claimedAtMs: number; settledAtMs?: number } | undefined {
    const row = this.db.prepare<[string, number], { generation: number; state: AeepCloseClaimState; claimed_at_ms: number; settled_at_ms: number | null }>(
      'SELECT generation, state, claimed_at_ms, settled_at_ms FROM aeep_close_claim WHERE dispatch_key = ? AND pull_request_number = ?').get(key, pullRequestNumber);
    return row === undefined ? undefined : { generation: row.generation, state: row.state, claimedAtMs: row.claimed_at_ms, ...(row.settled_at_ms === null ? {} : { settledAtMs: row.settled_at_ms }) };
  }

  /**
   * Writes a row that is already finished, for a run made outside the gateway's queue (`factory resume`). It is never
   * `queued` or `running`, so the gateway's start-up recovery never picks it up and runs the ticket a second time.
   */
  recordFinished(key: string, input: JobRecordInput, state: FinalJobState, result?: string): string {
    const id = this.newId();
    const at = this.now().toISOString();
    this.db
      .prepare('INSERT INTO job_ledger (id, job_key, source, summary, payload, state, attempts, recoveries, created_at, updated_at, result) VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?)')
      .run(id, key, input.source, redactText(input.summary).slice(0, MAX_SUMMARY_CHARS), JSON.stringify(redactGatePayload(input.payload) ?? null), state, at, at, result === undefined ? null : redactJobError(result));
    return id;
  }

  claim(id: string): boolean {
    const result = this.db.prepare(`UPDATE job_ledger SET state = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ? AND state = 'queued' AND dispatch_key IS NULL`).run(this.now().toISOString(), id);
    return result.changes === 1;
  }

  finish(id: string, state: FinalJobState, error?: string, result?: string): void {
    this.db.prepare('UPDATE job_ledger SET state = ?, last_error = ?, result = ?, updated_at = ? WHERE id = ? AND dispatch_key IS NULL').run(state, error === undefined ? null : redactJobError(error), result === undefined ? null : redactJobError(result), this.now().toISOString(), id);
  }

  /** The state of the newest row for a key, or undefined when the key has none. */
  latestStateOf(key: string): JobState | undefined {
    return this.db.prepare<[string], { state: JobState }>('SELECT state FROM job_ledger WHERE job_key = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(key)?.state;
  }

  /**
   * Moves the newest row for a key on from one exact finished result, as a waiting plan's ticket row does when its
   * resume starts and ends (ADR 0130). A row in any other state or with any other result is left as it is.
   */
  replaceResult(key: string, from: string, state: FinalJobState, result: string): boolean {
    const latest = this.db.prepare<[string], { id: string }>('SELECT id FROM job_ledger WHERE job_key = ? ORDER BY created_at DESC, id DESC LIMIT 1').get(key);
    if (latest === undefined) return false;
    const changed = this.db.prepare(`UPDATE job_ledger SET state = ?, result = ?, updated_at = ? WHERE id = ? AND state = 'done' AND result = ? AND dispatch_key IS NULL`).run(state, redactJobError(result), this.now().toISOString(), latest.id, redactJobError(from));
    return changed.changes === 1;
  }

  /**
   * A job left `queued` never started, so it is simply queued again. A job left `running` was cut off mid-run:
   * it gets one more go, and if it is cut off again it is parked as `quarantined` rather than looping forever.
   */
  recover(): RecoveryResult {
    return this.db.transaction((): RecoveryResult => {
      const at = this.now().toISOString();
      const rows = this.db.prepare<[], Row>(`SELECT * FROM job_ledger WHERE dispatch_key IS NULL AND state IN ('queued', 'running') ORDER BY created_at, id`).all();
      const requeue = this.db.prepare(`UPDATE job_ledger SET state = 'queued', recoveries = recoveries + ?, updated_at = ? WHERE id = ?`);
      const park = this.db.prepare(`UPDATE job_ledger SET state = 'quarantined', last_error = ?, updated_at = ? WHERE id = ?`);
      const result: RecoveryResult = { requeued: [], abandoned: [] };
      for (const row of rows) {
        const wasRunning = row.state === 'running';
        if (wasRunning && row.recoveries > 0) {
          park.run('interrupted again after one re-queue', at, row.id);
          result.abandoned.push(toJobRow(row));
          continue;
        }
        requeue.run(wasRunning ? 1 : 0, at, row.id);
        result.requeued.push({ ...toJobRow(row), leftIn: row.state, state: 'queued', recoveries: row.recoveries + (wasRunning ? 1 : 0) });
      }
      return result;
    })();
  }

  get(id: string): JobRow | undefined {
    const row = this.db.prepare<[string], Row>('SELECT * FROM job_ledger WHERE id = ?').get(id);
    return row === undefined ? undefined : toJobRow(row);
  }

  /** Newest first. The payload is left out on purpose. */
  list(options: { state?: JobState; limit: number }): JobListing {
    const counts = Object.fromEntries(JOB_STATES.map((state) => [state, 0])) as Record<JobState, number>;
    for (const row of this.db.prepare<[], { state: JobState; total: number }>('SELECT state, COUNT(*) AS total FROM job_ledger GROUP BY state').all()) counts[row.state] = row.total;
    const where = options.state === undefined ? '' : 'WHERE state = ?';
    const args = options.state === undefined ? [options.limit] : [options.state, options.limit];
    const rows = this.db.prepare<unknown[], Row>(`SELECT * FROM job_ledger ${where} ORDER BY created_at DESC, id DESC LIMIT ?`).all(...args);
    return { counts, jobs: rows.map(toJobSummary) };
  }

  /**
   * Quarantined rows that are still the newest row for their key, newest first, and how many there are. A ticket sent
   * again gets a newer row, so its old hold drops out without any row being changed.
   */
  latestHeld(limit: number): { total: number; jobs: JobSummary[] } {
    const total = this.db.prepare<[], { total: number }>(`SELECT COUNT(*) AS total ${LATEST_HELD_FROM}`).get()?.total ?? 0;
    const rows = this.db.prepare<[number], Row>(`SELECT held.* ${LATEST_HELD_FROM} ORDER BY held.created_at DESC, held.id DESC LIMIT ?`).all(limit);
    return { total, jobs: rows.map(toJobSummary) };
  }

  /** Jobs accepted from `fromIso` to `toIso`, oldest first. The payload is read only inside SQLite, for the ticket flag. */
  createdBetween(fromIso: string, toIso: string): WindowJob[] {
    return this.db
      .prepare<[string, string], Omit<Row, 'payload'> & { is_ticket: number }>(
        `SELECT id, job_key, source, summary, state, attempts, recoveries, created_at, updated_at, last_error, result,
           (json_extract(payload, '$.kind') = 'work-item' OR json_extract(payload, '$.event.kind') = 'ticket') AS is_ticket
         FROM job_ledger WHERE dispatch_key IS NULL AND created_at >= ? AND created_at <= ? ORDER BY created_at, id`,
      )
      .all(fromIso, toIso)
      .map((row) => ({ ...toJobSummary(row), ticket: row.is_ticket === 1 }));
  }

  /** Records an accepted steering note: the job key comes from the run id, and the note's text is not stored. */
  recordSteer(runId: string, who: string, noteChars: number): void {
    this.db.prepare('INSERT INTO steering_notes (job_key, run_id, who, note_chars, created_at) VALUES (?, ?, ?, ?, ?)').run(eventIdOf(runId), runId, who, noteChars, this.now().toISOString());
  }

  /** Steering notes sent from `fromIso` to `toIso`, oldest first. */
  steersBetween(fromIso: string, toIso: string): SteerRow[] {
    return this.db
      .prepare<[string, string], { job_key: string; run_id: string; who: string; note_chars: number; created_at: string }>('SELECT job_key, run_id, who, note_chars, created_at FROM steering_notes WHERE created_at >= ? AND created_at <= ? ORDER BY created_at, id')
      .all(fromIso, toIso)
      .map((row) => ({ key: row.job_key, runId: row.run_id, who: row.who, noteChars: row.note_chars, at: row.created_at }));
  }

  /**
   * Deletes steering notes sent before `now - days`, but only once no job row for the key outlives them: a note is kept
   * while its key has an unfinished row or one touched inside the window, so a kept job never reads as hands-off.
   */
  purgeSteers(days: number): number {
    if (!(Number.isInteger(days) && days > 0)) throw new RangeError('retention days must be a positive whole number');
    const cutoff = new Date(this.now().getTime() - days * DAY_MS).toISOString();
    const placeholders = FINISHED.map(() => '?').join(', ');
    return this.db
      .prepare(
        `DELETE FROM steering_notes WHERE created_at < ? AND NOT EXISTS (
           SELECT 1 FROM job_ledger job WHERE job.job_key = steering_notes.job_key AND (job.state NOT IN (${placeholders}) OR job.updated_at >= ?))`,
      )
      .run(cutoff, ...FINISHED, cutoff).changes;
  }

  /** Deletes finished rows last touched before `now - days`. Unfinished rows are never purged. */
  purgeFinished(days: number): number {
    if (!(Number.isInteger(days) && days > 0)) throw new RangeError('retention days must be a positive whole number');
    const cutoff = new Date(this.now().getTime() - days * DAY_MS).toISOString();
    const placeholders = FINISHED.map(() => '?').join(', ');
    return this.db.prepare(`DELETE FROM job_ledger WHERE dispatch_key IS NULL AND state IN (${placeholders}) AND updated_at < ?`).run(...FINISHED, cutoff).changes;
  }

  close(): void {
    this.db.close();
  }
}

