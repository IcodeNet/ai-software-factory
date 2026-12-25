import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AEEP_SETTLEMENT_QUIET_MS, AeepSettlementCore, createLedgerCloseRecords, type AeepSettlementObserver } from './aeep-settlement';
import { AEEP_PR_UNRESOLVED_WINDOW_MS } from './aeep-pr-repair';
import { AeepReceiptReceiver } from './aeep-receipt';
import { HOLD_END_MS, HOLD_JOB, HOLD_START_MS, HOLD_TASK, makeHeldLedger } from './__mocks__/makeMockAeepHold.mock';
import { SqliteJobLedger } from '../ledger/job-ledger';

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dbFile = () => { const d = mkdtempSync(path.join(tmpdir(), 'aeep-settle-')); dirs.push(d); return path.join(d, 'ledger.db'); };

const observer = (answer: Awaited<ReturnType<AeepSettlementObserver['listForSettlement']>>): AeepSettlementObserver => ({ listForSettlement: vi.fn(async () => answer) });
const allowAll = { permitsReservation: async () => true, permitsRead: async () => true };
/** The first moment evidence may be dated: the end of the calls plus the quiet period. */
const AFTER = HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS;

describe('AEEP hold settlement in the ledger: evidence', () => {
  it('should hold the reassignment after a revoked started attempt, before anything is settled', () => {
    const { ledger, dispatch, ack } = makeHeldLedger();
    try {
      expect(ack).toEqual({ kind: 'revoked', effect: 'effect-may-be-in-flight' });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
      expect(ledger.lookupAeepDispatch(dispatch.key)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should record did-not-land when the observer found no pull request on the head after the calls ended', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 5, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'settled', outcome: 'did-not-land' });
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER + 5 });
    } finally { ledger.close(); }
  });

  it('should settle nothing from a repair closing record alone', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, AFTER + 10, AFTER + 20);
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should record closed-by-repair when the observer saw only closed pull requests that the repair job closed', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, HOLD_END_MS - 10, HOLD_END_MS - 5);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 1, pullRequests: [{ number: 7, open: false }] }, AFTER + 2, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
    } finally { ledger.close(); }
  });
});

describe('AEEP hold settlement in the ledger: refusals', () => {
  it('should refuse without evidence and leave the hold in place', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [{ number: 7, open: true }] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'pull-request-open' });
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [{ number: 8, open: false }] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'closed-elsewhere' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse while the calls are still open', () => {
    const { ledger, dispatch } = makeHeldLedger({ end: 'open' });
    try {
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, pullRequests: [] }, HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'in-flight' });
    } finally { ledger.close(); }
  });

  it('should refuse evidence read before the calls ended', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS - 1, pullRequests: [] }, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'evidence-too-early' });
    } finally { ledger.close(); }
  });

  it('should refuse an empty list after a completed end, because the gateway read that pull request back', () => {
    const { ledger, dispatch } = makeHeldLedger({ end: 'completed' });
    try {
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, pullRequests: [] }, HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'contradicts-completed-effect' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should wait the quiet period after every end reason, because a list read straight after a write can lag behind it', () => {
    for (const end of ['revoked', 'authority-lost', 'deadline', 'failed'] as const) {
      const { ledger, dispatch } = makeHeldLedger({ end });
      try {
        expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS - 1, pullRequests: [] }, HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, AEEP_SETTLEMENT_QUIET_MS))
          .toEqual({ kind: 'refused', reason: 'evidence-too-early' });
        expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, pullRequests: [] }, HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS, AEEP_SETTLEMENT_QUIET_MS))
          .toEqual({ kind: 'settled', outcome: 'did-not-land' });
      } finally { ledger.close(); }
    }
  });

  it('should refuse a key that is not revoked, one where nothing started, a bound one and an unknown one', () => {
    const evidence = { source: 'observer', observedAtMs: HOLD_END_MS, pullRequests: [] } as const;
    const live = makeHeldLedger({ revoke: false });
    const unstarted = makeHeldLedger({ start: false });
    const bound = makeHeldLedger();
    try {
      expect(live.ledger.settleAeepEffect(live.dispatch.key, evidence, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'refused', reason: 'not-revoked' });
      expect(unstarted.ack?.effect).toBe('no-effect-started');
      expect(unstarted.ledger.settleAeepEffect(unstarted.dispatch.key, evidence, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'refused', reason: 'nothing-started' });
      expect(unstarted.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBeUndefined();
      expect(bound.ledger.bindAeepPullRequest({ ...bound.intent, pullRequestNumber: 7 })).toBe('bound');
      expect(bound.ledger.settleAeepEffect(bound.dispatch.key, evidence, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'refused', reason: 'bound' });
      expect(bound.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-and-bound');
      expect(bound.ledger.settleAeepEffect('f'.repeat(64), evidence, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'refused', reason: 'unknown-key' });
    } finally { live.ledger.close(); unstarted.ledger.close(); bound.ledger.close(); }
  });

  it('should throw on malformed evidence and write nothing', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(() => ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: Number.NaN, pullRequests: [] }, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toThrow('Invalid settlement');
      expect(() => ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS + 10, pullRequests: [] }, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toThrow('Invalid settlement');
      expect(() => ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: HOLD_END_MS, pullRequests: [{ number: 0, open: false }] }, HOLD_END_MS, AEEP_SETTLEMENT_QUIET_MS)).toThrow('Invalid settlement');
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });
});

describe('AEEP hold settlement: twice, a race and a restart', () => {
  it('should keep the first settlement and answer already-settled to a second one that agrees, or to an operator', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 4, pullRequests: [] }, AFTER + 4, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'already-settled', outcome: 'did-not-land' });
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'checked by hand', AFTER + 5, AEEP_PR_UNRESOLVED_WINDOW_MS)).toEqual({ kind: 'already-settled', outcome: 'did-not-land' });
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER + 1 });
    } finally { ledger.close(); }
  });

  it('should refuse a new attempt for the settled key in either order, and keep the settlement', () => {
    const { ledger, dispatch, intent } = makeHeldLedger();
    try {
      expect(ledger.startAeepPrEffect(intent, HOLD_TASK, 1, HOLD_END_MS + 1)).toBe('fenced');
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 1, pullRequests: [] }, AFTER + 2, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'settled', outcome: 'did-not-land' });
      expect(ledger.observeAeepGrant(HOLD_TASK, 2)).toBe('ok');
      expect(ledger.startAeepPrEffect(intent, HOLD_TASK, 1, AFTER + 3)).toBe('fenced');
      expect(ledger.readAeepEffect(dispatch.key)).toEqual({ fence: 1, startedAtMs: HOLD_START_MS, endedAtMs: HOLD_END_MS, endReason: 'revoked' });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('did-not-land');
    } finally { ledger.close(); }
  });

  it('should report a pull request bound after an evidence settlement as landed, but keep an operator clearance', () => {
    const settled = makeHeldLedger();
    const cleared = makeHeldLedger();
    try {
      expect(settled.ledger.settleAeepEffect(settled.dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'settled', outcome: 'did-not-land' });
      settled.ledger.bindAeepPullRequest({ ...settled.intent, pullRequestNumber: 7 });
      expect(settled.ledger.statusAeepDispatch(HOLD_JOB)).toMatchObject({ pullRequestNumber: 7, revokedEffect: 'landed-and-bound' });
      cleared.ledger.bindAeepPullRequest({ ...cleared.intent, pullRequestNumber: 7 });
      cleared.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'the bound draft is closed by hand', HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(cleared.ledger.statusAeepDispatch(HOLD_JOB)).toMatchObject({ pullRequestNumber: 7, revokedEffect: 'cleared-by-operator' });
    } finally { settled.ledger.close(); cleared.ledger.close(); }
  });

  it('should hold the write lock for the whole settle and clear transactions', () => {
    const file = dbFile();
    const { ledger, dispatch } = makeHeldLedger({ file });
    const other = new Database(file, { timeout: 0 });
    try {
      const probe = (): string => { try { other.exec('BEGIN IMMEDIATE'); other.exec('ROLLBACK'); return 'free'; } catch { return 'locked'; } };
      const seen: string[] = [];
      const realPrepare = Database.prototype.prepare;
      vi.spyOn(Database.prototype, 'prepare').mockImplementation(function (this: InstanceType<typeof Database>, source: string) {
        if (/^SELECT outcome(, evidence_at_ms)?, settled_at_ms FROM aeep_settlement/.test(source)) seen.push(probe());
        return realPrepare.call(this, source);
      });
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER, AEEP_SETTLEMENT_QUIET_MS);
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'checked', HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(seen).toEqual(['locked', 'locked']);
    } finally { other.close(); ledger.close(); }
  });

  it('should keep the settlement and the clearance record after a restart on a file-backed ledger', () => {
    const file = dbFile();
    const first = makeHeldLedger({ file });
    first.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'checked the code host by hand', HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_UNRESOLVED_WINDOW_MS);
    first.ledger.close();
    const reopened = new SqliteJobLedger(file);
    try {
      expect(reopened.readAeepSettlement(first.dispatch.key)).toEqual({ outcome: 'cleared-by-operator', evidence: 'operator', evidenceAtMs: HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS,
        settledAtMs: HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS, operator: 'ops-amy', reason: 'checked the code host by hand' });
      expect(reopened.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
      expect(reopened.settleAeepEffect(first.dispatch.key, { source: 'observer', observedAtMs: AFTER + 1, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
    } finally { reopened.close(); }
  });

  it('should add the settlement tables to a ledger file made before they existed', () => {
    const file = dbFile();
    const old = new Database(file);
    old.exec('CREATE TABLE job_ledger (id TEXT PRIMARY KEY, job_key TEXT NOT NULL, source TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)');
    old.close();
    const ledger = new SqliteJobLedger(file);
    try {
      expect(ledger.readAeepSettlement('f'.repeat(64))).toBeUndefined();
      expect(ledger.settleAeepEffect('f'.repeat(64), { source: 'observer', observedAtMs: 1, pullRequests: [] }, 1, AEEP_SETTLEMENT_QUIET_MS)).toEqual({ kind: 'refused', reason: 'unknown-key' });
    } finally { ledger.close(); }
  });
});

describe('AEEP operator hold clearance in the ledger', () => {
  it('should clear a hold with who, when and why, and report it on the status and lookup reads', () => {
    const { ledger, dispatch } = makeHeldLedger({ end: 'deadline' });
    try {
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'the code host shows no branch and no pull request', HOLD_END_MS + 1, AEEP_PR_UNRESOLVED_WINDOW_MS))
        .toEqual({ kind: 'cleared', dispatchKey: dispatch.key, clearedAtMs: HOLD_END_MS + 1 });
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'cleared-by-operator', evidence: 'operator', evidenceAtMs: HOLD_END_MS + 1, settledAtMs: HOLD_END_MS + 1,
        operator: 'ops-amy', reason: 'the code host shows no branch and no pull request' });
      expect(ledger.lookupAeepDispatch(dispatch.key)?.revokedEffect).toBe('cleared-by-operator');
    } finally { ledger.close(); }
  });

  it('should refuse while calls are open inside the in-flight window, and allow it once the window has passed', () => {
    const { ledger } = makeHeldLedger({ end: 'open' });
    try {
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'stuck', HOLD_START_MS + AEEP_PR_UNRESOLVED_WINDOW_MS - 1, AEEP_PR_UNRESOLVED_WINDOW_MS)).toEqual({ kind: 'refused', reason: 'in-flight' });
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'stuck', HOLD_START_MS + AEEP_PR_UNRESOLVED_WINDOW_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toMatchObject({ kind: 'cleared' });
    } finally { ledger.close(); }
  });

  it('should refuse an unknown job, a key that is not revoked and one where nothing started', () => {
    const live = makeHeldLedger({ revoke: false });
    const unstarted = makeHeldLedger({ start: false });
    try {
      expect(live.ledger.clearAeepHold('job-404', 'ops-amy', 'x', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toEqual({ kind: 'refused', reason: 'unknown-job' });
      expect(live.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'x', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toEqual({ kind: 'refused', reason: 'not-revoked' });
      expect(unstarted.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'x', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toEqual({ kind: 'refused', reason: 'nothing-started' });
    } finally { live.ledger.close(); unstarted.ledger.close(); }
  });

  it('should throw on a missing operator or reason, and mask personal data in the reason', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(() => ledger.clearAeepHold(HOLD_JOB, '', 'reason', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toThrow('Invalid hold clearance');
      expect(() => ledger.clearAeepHold(HOLD_JOB, 'ops amy', 'reason', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toThrow('Invalid hold clearance');
      expect(() => ledger.clearAeepHold(HOLD_JOB, 'ops-amy', '   ', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS)).toThrow('Invalid hold clearance');
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'asked jane.doe@example.com', HOLD_END_MS, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(ledger.readAeepSettlement(dispatch.key)?.reason).not.toContain('jane.doe@example.com');
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement core', () => {
  it('should settle from the observer and report did-not-land on the receipt status read', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      const watch = observer([]);
      const core = new AeepSettlementCore(ledger, watch, () => AFTER + 1);
      expect(await core.settleFromObserver(dispatch)).toEqual({ kind: 'settled', outcome: 'did-not-land' });
      expect(watch.listForSettlement).toHaveBeenCalledWith('example/widgets', `refs/heads/aeep/${dispatch.key}`, undefined);
      const read = await new AeepReceiptReceiver(ledger, allowAll).read({}, 'status', HOLD_JOB);
      expect(read).toEqual({ kind: 'observed', receipt: { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: HOLD_JOB, state: 'quarantined', revokedEffect: 'did-not-land' } });
      expect(await new AeepReceiptReceiver(ledger, allowAll).read({}, 'lookup', dispatch.key)).toMatchObject({ kind: 'observed', receipt: { revokedEffect: 'did-not-land' } });
    } finally { ledger.close(); }
  });

  it('should take the evidence time before the read, so a slow read cannot make old evidence look new', async () => {
    const { ledger, dispatch } = makeHeldLedger({ end: 'deadline' });
    try {
      let now = HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS - 1;
      const slow: AeepSettlementObserver = { listForSettlement: async () => { now += 60_000; return []; } };
      expect(await new AeepSettlementCore(ledger, slow, () => now).settleFromObserver(dispatch)).toEqual({ kind: 'refused', reason: 'evidence-too-early' });
    } finally { ledger.close(); }
  });

  it('should record nothing when the observer cannot read, answers something that is not a list, or is missing', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(await new AeepSettlementCore(ledger, observer('unreadable'), () => HOLD_END_MS).settleFromObserver(dispatch)).toEqual({ kind: 'refused', reason: 'no-evidence' });
      const odd: AeepSettlementObserver = { listForSettlement: async () => ({}) as unknown as [] };
      expect(await new AeepSettlementCore(ledger, odd, () => HOLD_END_MS).settleFromObserver(dispatch)).toEqual({ kind: 'refused', reason: 'no-evidence' });
      const broken: AeepSettlementObserver = { listForSettlement: async () => { throw new Error('offline'); } };
      expect(await new AeepSettlementCore(ledger, broken, () => HOLD_END_MS).settleFromObserver(dispatch)).toEqual({ kind: 'refused', reason: 'no-evidence' });
      expect(await new AeepSettlementCore(ledger, undefined, () => HOLD_END_MS).settleFromObserver(dispatch)).toEqual({ kind: 'refused', reason: 'no-evidence' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should refuse an invalid dispatch before reading, and answer unavailable when the ledger throws', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      const watch = observer([]);
      expect(await new AeepSettlementCore(ledger, watch, () => HOLD_END_MS).settleFromObserver({ key: 'nope' })).toEqual({ kind: 'refused', reason: 'invalid' });
      expect(watch.listForSettlement).not.toHaveBeenCalled();
      vi.spyOn(ledger, 'settleAeepEffect').mockImplementation(() => { throw new Error('database is locked'); });
      expect(await new AeepSettlementCore(ledger, watch, () => HOLD_END_MS).settleFromObserver(dispatch)).toEqual({ kind: 'unavailable' });
    } finally { ledger.close(); }
  });

  it('should clear a hold through the core, and answer invalid or unavailable without throwing', () => {
    const { ledger } = makeHeldLedger();
    try {
      const core = new AeepSettlementCore(ledger, undefined, () => HOLD_END_MS + 9);
      expect(core.clearHold(HOLD_JOB, 'ops amy', 'reason')).toEqual({ kind: 'invalid' });
      expect(core.clearHold(HOLD_JOB, 'ops-amy', 'checked')).toMatchObject({ kind: 'cleared', clearedAtMs: HOLD_END_MS + 9 });
      vi.spyOn(ledger, 'clearAeepHold').mockImplementation(() => { throw new Error('database is locked'); });
      expect(core.clearHold(HOLD_JOB, 'ops-amy', 'checked')).toEqual({ kind: 'unavailable' });
    } finally { ledger.close(); }
  });
});

describe('AEEP repair closing record: settles only from a listing of the whole head taken after the close', () => {
  const settleRead = (answer: Awaited<ReturnType<AeepSettlementObserver['listForSettlement']>>) => ({ observer: observer(answer), repository: 'example/widgets' });

  it('should settle closed-by-repair when the listing after the close shows only pull requests the repair job closed', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      const read = settleRead([{ number: 7, open: false }]);
      expect(await createLedgerCloseRecords(ledger, () => AFTER + 5, read).record(dispatch.key, 7, AFTER)).toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
      expect(read.observer.listForSettlement).toHaveBeenCalledWith('example/widgets', `refs/heads/aeep/${dispatch.key}`);
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'closed-by-repair', evidence: 'observer', evidenceAtMs: AFTER + 5, settledAtMs: AFTER + 5 });
    } finally { ledger.close(); }
  });

  it('should refuse when the pull request was reopened before the check, so a reopen keeps the hold', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(await createLedgerCloseRecords(ledger, () => AFTER + 5, settleRead([{ number: 7, open: true }])).record(dispatch.key, 7, AFTER))
        .toEqual({ kind: 'refused', reason: 'pull-request-open' });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should bring the hold back on the next run when the pull request was reopened after the settlement read but before the settlement was written', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      // The code host answers "closed"; the reopen lands after that answer, so the settlement is written while the pull request is open.
      const records = createLedgerCloseRecords(ledger, () => AFTER + 5, settleRead([{ number: 7, open: false }]));
      expect(await records.record(dispatch.key, 7, AFTER)).toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('closed-by-repair');
      // The next repair run lists the reopened pull request open and passes it on before it closes or flags anything.
      const next = createLedgerCloseRecords(ledger, () => AFTER + 70, settleRead([{ number: 7, open: true }]));
      expect(await next.observeOpen?.(dispatch.key, 7, AFTER + 60)).toEqual({ kind: 'contradicts-settlement', outcome: 'closed-by-repair', jobId: HOLD_JOB });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
    } finally { ledger.close(); }
  });

  it('should refuse when the head also has a closed pull request that the repair job did not close', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(await createLedgerCloseRecords(ledger, () => AFTER + 5, settleRead([{ number: 6, open: false }, { number: 7, open: false }])).record(dispatch.key, 7, AFTER))
        .toEqual({ kind: 'refused', reason: 'closed-elsewhere' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should refuse a list that misses a pull request the repair job closed on the head, because the list is stale or incomplete', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(await createLedgerCloseRecords(ledger, () => AFTER + 5, settleRead([])).record(dispatch.key, 7, AFTER)).toEqual({ kind: 'refused', reason: 'list-incomplete' });
      ledger.recordAeepRepairClose(dispatch.key, 8, AFTER, AFTER + 1);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 6, pullRequests: [{ number: 7, open: false }] }, AFTER + 6, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'list-incomplete' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should refuse a listing taken before the latest repair close on the key, because it cannot show what happened after the close', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, AFTER, AFTER + 10);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 9, pullRequests: [{ number: 7, open: false }] }, AFTER + 11, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'listed-before-close' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 10, pullRequests: [{ number: 7, open: false }] }, AFTER + 11, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
    } finally { ledger.close(); }
  });

  it('should date the listing check from the latest close when the repair job closed the same pull request twice', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, AFTER, AFTER + 10);
      ledger.recordAeepRepairClose(dispatch.key, 7, AFTER + 20, AFTER + 30);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 15, pullRequests: [{ number: 7, open: false }] }, AFTER + 31, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'refused', reason: 'listed-before-close' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 30, pullRequests: [{ number: 7, open: false }] }, AFTER + 31, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
    } finally { ledger.close(); }
  });

  it('should take the evidence time before the settlement read, so a slow read cannot make old evidence look new', async () => {
    const { ledger, dispatch } = makeHeldLedger({ end: 'deadline' });
    try {
      let now = AFTER - 1;
      const slow = { repository: 'example/widgets', observer: { listForSettlement: async () => { now += 60_000; return [{ number: 7, open: false }]; } } };
      expect(await createLedgerCloseRecords(ledger, () => now, slow).record(dispatch.key, 7, AFTER - 2)).toEqual({ kind: 'refused', reason: 'evidence-too-early' });
      expect(ledger.readAeepSettlement(dispatch.key)).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should keep the record but settle nothing without a complete listing of the head', async () => {
    const without = makeHeldLedger();
    const unreadable = makeHeldLedger();
    try {
      expect(await createLedgerCloseRecords(without.ledger, () => AFTER + 5).record(without.dispatch.key, 7, AFTER)).toEqual({ kind: 'refused', reason: 'no-evidence' });
      expect(await createLedgerCloseRecords(unreadable.ledger, () => AFTER + 5, settleRead('unreadable')).record(unreadable.dispatch.key, 7, AFTER))
        .toEqual({ kind: 'refused', reason: 'no-evidence' });
      expect(without.ledger.readAeepSettlement(without.dispatch.key)).toBeUndefined();
      expect(unreadable.ledger.readAeepSettlement(unreadable.dispatch.key)).toBeUndefined();
      expect(await createLedgerCloseRecords(without.ledger, () => AFTER + 6, settleRead([{ number: 7, open: false }])).record(without.dispatch.key, 7, AFTER))
        .toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
    } finally { without.ledger.close(); unreadable.ledger.close(); }
  });

  it('should settle a close listed inside the quiet period once a later listing of the head is taken after it', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, HOLD_END_MS + 1, HOLD_END_MS + 2);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [{ number: 7, open: false }] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'settled', outcome: 'closed-by-repair' });
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement: later evidence that contradicts it', () => {
  const settleEmpty = (ledger: SqliteJobLedger, key: string) => ledger.settleAeepEffect(key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);

  it('should keep did-not-land, answer contradicts-settlement for a later list with a pull request, and read landed-after-settlement', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      settleEmpty(ledger, dispatch.key);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 9, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'did-not-land', jobId: HOLD_JOB });
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER + 1,
        contradiction: { source: 'observer', seenAtMs: AFTER + 2 } });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      expect(ledger.lookupAeepDispatch(dispatch.key)?.revokedEffect).toBe('landed-after-settlement');
    } finally { ledger.close(); }
  });

  it('should read landed-after-settlement when the repair job records a close on a key settled as did-not-land', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      settleEmpty(ledger, dispatch.key);
      expect(ledger.recordAeepRepairClose(dispatch.key, 9, AFTER + 2, AFTER + 3)).toEqual({ kind: 'contradicts-settlement', outcome: 'did-not-land', jobId: HOLD_JOB });
      expect(ledger.readAeepSettlement(dispatch.key)?.contradiction).toEqual({ source: 'repair', seenAtMs: AFTER + 3 });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
    } finally { ledger.close(); }
  });

  it('should read landed-after-settlement when a later list shows a pull request settled as closed-by-repair open again', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      expect(ledger.recordAeepRepairClose(dispatch.key, 7, AFTER, AFTER + 1)).toEqual({ kind: 'recorded' });
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 7, open: false }] }, AFTER + 2, AEEP_SETTLEMENT_QUIET_MS);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 3, pullRequests: [{ number: 7, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'closed-by-repair', jobId: HOLD_JOB });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
    } finally { ledger.close(); }
  });

  it('should answer already-settled to evidence that agrees, and to an open list taken before a closed-by-repair settlement', () => {
    const empty = makeHeldLedger();
    const closed = makeHeldLedger();
    try {
      settleEmpty(empty.ledger, empty.dispatch.key);
      expect(empty.ledger.settleAeepEffect(empty.dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [] }, AFTER + 2, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'did-not-land' });
      closed.ledger.recordAeepRepairClose(closed.dispatch.key, 7, AFTER, AFTER + 1);
      closed.ledger.settleAeepEffect(closed.dispatch.key, { source: 'observer', observedAtMs: AFTER + 5, pullRequests: [{ number: 7, open: false }] }, AFTER + 5, AEEP_SETTLEMENT_QUIET_MS);
      expect(closed.ledger.settleAeepEffect(closed.dispatch.key, { source: 'observer', observedAtMs: AFTER + 4, pullRequests: [{ number: 7, open: true }] }, AFTER + 6, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'closed-by-repair' });
      expect(empty.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('did-not-land');
      expect(closed.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('closed-by-repair');
    } finally { empty.ledger.close(); closed.ledger.close(); }
  });

  it('should log a warning with the job id when the core or the closing record meets contradicting evidence', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      settleEmpty(ledger, dispatch.key);
      const warn = vi.fn();
      expect(await new AeepSettlementCore(ledger, observer([{ number: 9, open: true }]), () => AFTER + 2, { warn }).settleFromObserver(dispatch))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'did-not-land', jobId: HOLD_JOB });
      await createLedgerCloseRecords(ledger, () => AFTER + 3, undefined, { warn }).record(dispatch.key, 9, AFTER + 2);
      expect(warn).toHaveBeenNthCalledWith(1, { jobId: HOLD_JOB, outcome: 'did-not-land', source: 'observer' },
        'AEEP evidence contradicts a settled reassignment hold; the first record stands and the status reads landed-after-settlement');
      expect(warn).toHaveBeenNthCalledWith(2, { jobId: HOLD_JOB, outcome: 'did-not-land', source: 'repair' },
        'AEEP evidence contradicts a settled reassignment hold; the first record stands and the status reads landed-after-settlement');
    } finally { ledger.close(); }
  });
});

describe('AEEP operator clearance of a hold that came back after an evidence settlement', () => {
  const settleEmpty = (ledger: SqliteJobLedger, key: string) => ledger.settleAeepEffect(key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);

  it('should clear a hold that a later binding brought back, record who, when and why, and keep the evidence record', () => {
    const { ledger, dispatch, intent } = makeHeldLedger();
    try {
      settleEmpty(ledger, dispatch.key);
      ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 7 });
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'closed draft 7 by hand, asked jane.doe@example.com', AFTER + 2, AEEP_PR_UNRESOLVED_WINDOW_MS))
        .toEqual({ kind: 'cleared', dispatchKey: dispatch.key, clearedAtMs: AFTER + 2 });
      expect(ledger.statusAeepDispatch(HOLD_JOB)).toMatchObject({ pullRequestNumber: 7, revokedEffect: 'cleared-by-operator' });
      expect(ledger.readAeepSettlement(dispatch.key)).toMatchObject({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER + 1,
        clearance: { operator: 'ops-amy', clearedAtMs: AFTER + 2 } });
      expect(ledger.readAeepSettlement(dispatch.key)?.clearance?.reason).not.toContain('jane.doe@example.com');
    } finally { ledger.close(); }
  });

  it('should clear a hold that contradicting evidence brought back, and answer already-settled to a second clearance', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      settleEmpty(ledger, dispatch.key);
      ledger.recordAeepRepairClose(dispatch.key, 9, AFTER + 2, AFTER + 3);
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'pull request 9 was closed by the repair job', AFTER + 4, AEEP_PR_UNRESOLVED_WINDOW_MS)).toMatchObject({ kind: 'cleared' });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-bob', 'again', AFTER + 5, AEEP_PR_UNRESOLVED_WINDOW_MS)).toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(ledger.readAeepSettlement(dispatch.key)?.clearance).toEqual({ operator: 'ops-amy', reason: 'pull request 9 was closed by the repair job', clearedAtMs: AFTER + 4 });
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement evidence after an operator clearance', () => {
  const settleEmpty = (ledger: SqliteJobLedger, key: string) => ledger.settleAeepEffect(key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);
  const contradictThenClear = (ledger: SqliteJobLedger, key: string) => {
    settleEmpty(ledger, key);
    ledger.settleAeepEffect(key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 9, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS);
    ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'pull request 9 was closed by hand', AFTER + 4, AEEP_PR_UNRESOLVED_WINDOW_MS);
  };

  it('should answer cleared-by-operator to evidence the clearance already covers, log no warning, and keep the earlier records', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      contradictThenClear(ledger, dispatch.key);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 3, pullRequests: [{ number: 9, open: true }] }, AFTER + 5, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(ledger.recordAeepRepairClose(dispatch.key, 9, AFTER + 5, AFTER + 6)).toEqual({ kind: 'recorded' });
      const warn = vi.fn();
      expect(await new AeepSettlementCore(ledger, observer([{ number: 9, open: false }]), () => AFTER + 7, { warn }).settleFromObserver(dispatch))
        .toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(warn).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER + 1,
        contradiction: { source: 'observer', seenAtMs: AFTER + 2 }, clearance: { operator: 'ops-amy', reason: 'pull request 9 was closed by hand', clearedAtMs: AFTER + 4 } });
    } finally { ledger.close(); }
  });

  it('should bring the hold back when an open pull request is seen after the clearance, and let an operator clear it again', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      contradictThenClear(ledger, dispatch.key);
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 6, pullRequests: [{ number: 9, open: true }] }, AFTER + 7, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: HOLD_JOB });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-bob', 'pull request 9 is closed again', AFTER + 8, AEEP_PR_UNRESOLVED_WINDOW_MS))
        .toEqual({ kind: 'cleared', dispatchKey: dispatch.key, clearedAtMs: AFTER + 8 });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
      expect(ledger.readAeepSettlement(dispatch.key)).toMatchObject({ contradiction: { source: 'observer', seenAtMs: AFTER + 2 },
        clearance: { operator: 'ops-amy', clearedAtMs: AFTER + 4 },
        laterContradictions: [{ source: 'observer', seenAtMs: AFTER + 6 }],
        laterClearances: [{ operator: 'ops-bob', reason: 'pull request 9 is closed again', clearedAtMs: AFTER + 8 }] });
    } finally { ledger.close(); }
  });

  it('should bring back a hold an operator cleared directly when an open pull request is seen after it, but not for the bound one', () => {
    const direct = makeHeldLedger();
    const bound = makeHeldLedger();
    try {
      direct.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'checked the head by hand', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(direct.ledger.settleAeepEffect(direct.dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [{ number: 9, open: true }] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(direct.ledger.settleAeepEffect(direct.dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 9, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: HOLD_JOB });
      expect(direct.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      bound.ledger.bindAeepPullRequest({ ...bound.intent, pullRequestNumber: 7 });
      bound.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'the bound draft is kept on purpose', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(bound.ledger.settleAeepEffect(bound.dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 7, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(bound.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
    } finally { direct.ledger.close(); bound.ledger.close(); }
  });
});

describe('AEEP settlement: a pull request bound after an operator clearance', () => {
  it('should bring the hold back when a pull request bound after a direct clearance is later listed open, and let a person clear it again', () => {
    const { ledger, dispatch, intent } = makeHeldLedger();
    try {
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'checked the head by hand', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 7 })).toBe('bound');
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 7, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: HOLD_JOB });
      expect(ledger.statusAeepDispatch(HOLD_JOB)).toMatchObject({ pullRequestNumber: 7, revokedEffect: 'landed-after-settlement' });
      expect(ledger.clearAeepHold(HOLD_JOB, 'ops-bob', 'draft 7 is kept on purpose', AFTER + 4, AEEP_PR_UNRESOLVED_WINDOW_MS))
        .toEqual({ kind: 'cleared', dispatchKey: dispatch.key, clearedAtMs: AFTER + 4 });
      expect(ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 5, pullRequests: [{ number: 7, open: true }] }, AFTER + 6, AEEP_SETTLEMENT_QUIET_MS))
        .toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
    } finally { ledger.close(); }
  });

  it('should bring the hold back from the repair job\'s own listing of a pull request bound after a clearance beside an evidence settlement', () => {
    const { ledger, dispatch, intent } = makeHeldLedger();
    try {
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);
      ledger.recordAeepRepairClose(dispatch.key, 9, AFTER + 2, AFTER + 3);
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'pull request 9 was closed by the repair job', AFTER + 4, AEEP_PR_UNRESOLVED_WINDOW_MS);
      ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 7 });
      expect(ledger.recordAeepOpenObservation(dispatch.key, 7, AFTER + 5, AFTER + 6))
        .toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: HOLD_JOB });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      expect(ledger.readAeepSettlement(dispatch.key)?.laterContradictions).toEqual([{ source: 'repair-listing', seenAtMs: AFTER + 5 }]);
    } finally { ledger.close(); }
  });

  it('should still leave out a pull request bound before the clearance, and read a binding from an older ledger file as made before it', () => {
    const file = dbFile();
    const { ledger, dispatch, intent } = makeHeldLedger({ file });
    try {
      ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 7 });
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'the bound draft is kept on purpose', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(ledger.recordAeepOpenObservation(dispatch.key, 7, AFTER + 2, AFTER + 3)).toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
    } finally { ledger.close(); }
    // A binding written before the column existed has no count; it must read as bound before every clearance, as before.
    const raw = new Database(file);
    raw.prepare('UPDATE job_ledger SET dispatch_pr_bound_clearances = NULL WHERE id = ?').run(HOLD_JOB);
    raw.close();
    const reopened = new SqliteJobLedger(file);
    try {
      expect(reopened.recordAeepOpenObservation(dispatch.key, 7, AFTER + 4, AFTER + 5)).toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(reopened.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
    } finally { reopened.close(); }
  });

  it('should still bring the hold back for another open pull request after the clearance, whether or not one is bound', () => {
    const bound = makeHeldLedger();
    const unbound = makeHeldLedger();
    try {
      bound.ledger.bindAeepPullRequest({ ...bound.intent, pullRequestNumber: 7 });
      bound.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'the bound draft is kept on purpose', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(bound.ledger.recordAeepOpenObservation(bound.dispatch.key, 8, AFTER + 2, AFTER + 3)).toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: HOLD_JOB });
      expect(bound.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
      // No pull request bound: the same clearance and listing must bring the hold back just the same.
      unbound.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'checked the head by hand', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
      expect(unbound.ledger.statusAeepDispatch(HOLD_JOB)?.pullRequestNumber).toBeUndefined();
      expect(unbound.ledger.recordAeepOpenObservation(unbound.dispatch.key, 8, AFTER + 2, AFTER + 3)).toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: HOLD_JOB });
      expect(unbound.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('landed-after-settlement');
    } finally { bound.ledger.close(); unbound.ledger.close(); }
  });

  it('should add the clearance-count column to an older ledger file that lacks it, and still leave out the pull request bound there', () => {
    const file = dbFile();
    const { ledger, dispatch, intent } = makeHeldLedger({ file });
    try {
      ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: 7 });
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'the bound draft is kept on purpose', AFTER, AEEP_PR_UNRESOLVED_WINDOW_MS);
    } finally { ledger.close(); }
    // Make the file what an older gateway wrote: a job_ledger table with no dispatch_pr_bound_clearances column at all.
    const columns = (db: Database.Database) => db.prepare<[], { name: string }>('PRAGMA table_info(job_ledger)').all().map((c) => c.name);
    const raw = new Database(file);
    try {
      raw.exec('ALTER TABLE job_ledger DROP COLUMN dispatch_pr_bound_clearances');
      expect(columns(raw)).not.toContain('dispatch_pr_bound_clearances');
    } finally { raw.close(); }
    const reopened = new SqliteJobLedger(file);
    try {
      expect(reopened.recordAeepOpenObservation(dispatch.key, 7, AFTER + 2, AFTER + 3)).toEqual({ kind: 'already-settled', outcome: 'cleared-by-operator' });
      expect(reopened.statusAeepDispatch(HOLD_JOB)).toMatchObject({ pullRequestNumber: 7, revokedEffect: 'cleared-by-operator' });
    } finally { reopened.close(); }
    const check = new Database(file, { readonly: true });
    try {
      expect(columns(check)).toContain('dispatch_pr_bound_clearances');
      expect(check.prepare<[string], { n: number | null }>('SELECT dispatch_pr_bound_clearances AS n FROM job_ledger WHERE id = ?').get(HOLD_JOB)?.n).toBeNull();
    } finally { check.close(); }
  });
});

describe('AEEP settlement: one contradiction row per return of the hold', () => {
  it('should write one row while a pull request stays open across repeated repair runs, and one more only after a clearance', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);
      for (const run of [0, 1, 2]) {
        const seenAt = AFTER + 10 + run * 10;
        expect(ledger.recordAeepOpenObservation(dispatch.key, 9, seenAt, seenAt + 1)).toEqual({ kind: 'contradicts-settlement', outcome: 'did-not-land', jobId: HOLD_JOB });
        expect(ledger.recordAeepRepairClose(dispatch.key, 9, seenAt, seenAt + 2)).toEqual({ kind: 'contradicts-settlement', outcome: 'did-not-land', jobId: HOLD_JOB });
      }
      const afterRuns = ledger.readAeepSettlement(dispatch.key);
      expect(afterRuns?.contradiction).toEqual({ source: 'repair-listing', seenAtMs: AFTER + 10 });
      expect(afterRuns?.laterContradictions).toBeUndefined();
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'pull request 9 was closed by hand', AFTER + 100, AEEP_PR_UNRESOLVED_WINDOW_MS);
      for (const seenAt of [AFTER + 110, AFTER + 120]) ledger.recordAeepOpenObservation(dispatch.key, 9, seenAt, seenAt + 1);
      expect(ledger.readAeepSettlement(dispatch.key)?.laterContradictions).toEqual([{ source: 'repair-listing', seenAtMs: AFTER + 110 }]);
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement tables are append-only in the database', () => {
  const TABLES = ['aeep_settlement', 'aeep_settlement_contradiction', 'aeep_hold_clearance'] as const;

  it('should refuse any update or delete on the settlement, contradiction and clearance tables, and keep every row', () => {
    const file = dbFile();
    const held = makeHeldLedger({ file });
    held.ledger.settleAeepEffect(held.dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);
    held.ledger.settleAeepEffect(held.dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 9, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS);
    held.ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'pull request 9 was closed by hand', AFTER + 4, AEEP_PR_UNRESOLVED_WINDOW_MS);
    held.ledger.close();
    const raw = new Database(file);
    try {
      for (const table of TABLES) {
        expect(() => raw.prepare(`UPDATE ${table} SET dispatch_key = 'changed'`).run()).toThrow(`${table} is append-only`);
        expect(() => raw.prepare(`DELETE FROM ${table}`).run()).toThrow(`${table} is append-only`);
        expect(raw.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n).toBe(1);
      }
    } finally { raw.close(); }
  });

  it('should refuse any update or delete on the later-close table, and keep every later close', () => {
    const file = dbFile();
    const held = makeHeldLedger({ file });
    for (const closedAt of [AFTER + 10, AFTER + 30, AFTER + 50]) held.ledger.recordAeepRepairClose(held.dispatch.key, 7, AFTER, closedAt);
    held.ledger.close();
    const raw = new Database(file);
    try {
      expect(() => raw.prepare("UPDATE aeep_repair_reclose SET closed_at_ms = 0").run()).toThrow('aeep_repair_reclose is append-only');
      expect(() => raw.prepare('DELETE FROM aeep_repair_reclose').run()).toThrow('aeep_repair_reclose is append-only');
      expect(raw.prepare<[], { closed_at_ms: number }>('SELECT closed_at_ms FROM aeep_repair_close').all()).toEqual([{ closed_at_ms: AFTER + 10 }]);
      expect(raw.prepare<[], { closed_at_ms: number }>('SELECT closed_at_ms FROM aeep_repair_reclose ORDER BY id').all())
        .toEqual([{ closed_at_ms: AFTER + 30 }, { closed_at_ms: AFTER + 50 }]);
    } finally { raw.close(); }
  });

  it('should still let the ledger prune and purge with settlement rows present, and leave them in place', () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER, pullRequests: [] }, AFTER + 1, AEEP_SETTLEMENT_QUIET_MS);
      ledger.settleAeepEffect(dispatch.key, { source: 'observer', observedAtMs: AFTER + 2, pullRequests: [{ number: 9, open: true }] }, AFTER + 3, AEEP_SETTLEMENT_QUIET_MS);
      ledger.clearAeepHold(HOLD_JOB, 'ops-amy', 'pull request 9 was closed by hand', AFTER + 4, AEEP_PR_UNRESOLVED_WINDOW_MS);
      const before = ledger.readAeepSettlement(dispatch.key);
      const later = AFTER + 365 * 24 * 60 * 60 * 1000;
      expect(() => {
        ledger.pruneAeepRevocationNonces(later, 1, 500);
        ledger.pruneAeepCloseClaims(later, 1, 500);
        ledger.purgeFinished(1);
        ledger.purgeSteers(1);
      }).not.toThrow();
      expect(ledger.readAeepSettlement(dispatch.key)).toEqual(before);
    } finally { ledger.close(); }
  });
});
