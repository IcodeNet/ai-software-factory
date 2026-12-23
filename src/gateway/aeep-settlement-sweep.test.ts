import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { HOLD_END_MS, HOLD_JOB, HOLD_START_MS, HOLD_TASK, makeHeldLedger, makeManyHeldLedger } from './__mocks__/makeMockAeepHold.mock';
import { AEEP_PR_REPAIR_RUN_TIMEOUT_MS } from './aeep-pr-repair';
import { AEEP_SETTLEMENT_QUIET_MS, type AeepSettlementObserver } from './aeep-settlement';
import { AEEP_SETTLEMENT_SWEEP_MAX_PER_RUN, AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING, createAeepSettlementSweep, type AeepSettlementSweepLedger } from './aeep-settlement-sweep';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dbFile = () => { const d = mkdtempSync(path.join(tmpdir(), 'aeep-sweep-')); dirs.push(d); return path.join(d, 'ledger.db'); };

const REPO = 'example/widgets';
/** The first moment the sweep may read a held key: the end of the calls plus the quiet period. */
const AFTER = HOLD_END_MS + AEEP_SETTLEMENT_QUIET_MS;
const never = () => ({ cancel: () => undefined });
const listing = (answer: Awaited<ReturnType<AeepSettlementObserver['listForSettlement']>>) => vi.fn<AeepSettlementObserver['listForSettlement']>(async () => answer);

function sweepOver(ledger: AeepSettlementSweepLedger, listForSettlement: AeepSettlementObserver['listForSettlement'], nowMs = AFTER,
  extra: { after?: (ms: number, task: () => void) => { cancel(): void }; warn?: (fields: Record<string, unknown>, message: string) => void; maxPerRun?: number } = {}) {
  return createAeepSettlementSweep({ ledger, settlement: { observer: { listForSettlement }, repository: REPO }, nowMs: () => nowMs,
    after: extra.after ?? never, logger: { warn: extra.warn ?? vi.fn(), info: vi.fn() }, ...(extra.maxPerRun === undefined ? {} : { maxPerRun: extra.maxPerRun }) });
}

describe('AEEP settlement sweep: the happy path', () => {
  it('should read the whole head in the pinned repository and record did-not-land when no pull request exists', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      const list = listing([]);
      const result = await sweepOver(ledger, list).run();
      expect(list).toHaveBeenCalledWith(REPO, `refs/heads/aeep/${dispatch.key}`, expect.any(AbortSignal));
      expect(result).toEqual({ kind: 'swept', settled: [{ jobId: HOLD_JOB, outcome: 'did-not-land' }], refused: [], contradicted: [], failed: [], deferred: 0 });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('did-not-land');
      expect(ledger.lookupAeepDispatch(dispatch.key)?.revokedEffect).toBe('did-not-land');
    } finally { ledger.close(); }
  });

  it('should keep the settlement across a restart of a file-backed ledger and read nothing on the next sweep', async () => {
    const file = dbFile();
    const first = makeHeldLedger({ file });
    await sweepOver(first.ledger, listing([])).run();
    first.ledger.close();
    const reopened = new SqliteJobLedger(file);
    try {
      expect(reopened.readAeepSettlement(first.dispatch.key)).toEqual({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER });
      expect(reopened.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('did-not-land');
      const again = listing([]);
      expect(await sweepOver(reopened, again, AFTER + 60_000).run()).toEqual({ kind: 'swept', settled: [], refused: [], contradicted: [], failed: [], deferred: 0 });
      expect(again).not.toHaveBeenCalled();
      expect(reopened.readAeepSettlement(first.dispatch.key)).toEqual({ outcome: 'did-not-land', evidence: 'observer', evidenceAtMs: AFTER, settledAtMs: AFTER });
    } finally { reopened.close(); }
  });

  it('should settle a hold held across a restart, when the read comes after the ledger is reopened', async () => {
    const file = dbFile();
    makeHeldLedger({ file }).ledger.close();
    const reopened = new SqliteJobLedger(file);
    try {
      await sweepOver(reopened, listing([])).run();
      expect(reopened.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('did-not-land');
    } finally { reopened.close(); }
  });

  it('should record closed-by-repair for a pull request the repair job closed inside the quiet period', async () => {
    const { ledger, dispatch } = makeHeldLedger();
    try {
      ledger.recordAeepRepairClose(dispatch.key, 7, HOLD_END_MS + 1, HOLD_END_MS + 2);
      await sweepOver(ledger, listing([{ number: 7, open: false }])).run();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('closed-by-repair');
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement sweep: refusals leave the hold in place', () => {
  it('should not read a key whose calls are still open', async () => {
    const { ledger } = makeHeldLedger({ end: 'open' });
    try {
      const list = listing([]);
      await sweepOver(ledger, list, AFTER + AEEP_PR_REPAIR_RUN_TIMEOUT_MS).run();
      expect(list).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should not read a key before the quiet period after the end has passed', async () => {
    const { ledger } = makeHeldLedger();
    try {
      const list = listing([]);
      await sweepOver(ledger, list, AFTER - 1).run();
      expect(list).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should not read a key that is not revoked', async () => {
    const { ledger } = makeHeldLedger({ revoke: false });
    try {
      const list = listing([]);
      await sweepOver(ledger, list).run();
      expect(list).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBeUndefined();
    } finally { ledger.close(); }
  });

  it('should not read a key a person has already cleared', async () => {
    const { ledger } = makeHeldLedger();
    try {
      ledger.clearAeepHold(HOLD_JOB, 'ops-anna', 'checked the code host by hand', AFTER, AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
      const list = listing([]);
      await sweepOver(ledger, list, AFTER + 1).run();
      expect(list).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
    } finally { ledger.close(); }
  });

  it('should refuse an open pull request on the head', async () => {
    const { ledger } = makeHeldLedger();
    try {
      expect(await sweepOver(ledger, listing([{ number: 7, open: true }])).run())
        .toEqual({ kind: 'swept', settled: [], refused: [{ jobId: HOLD_JOB, reason: 'pull-request-open' }], contradicted: [], failed: [], deferred: 0 });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse a closed pull request that the repair job did not close', async () => {
    const { ledger } = makeHeldLedger();
    try {
      expect(await sweepOver(ledger, listing([{ number: 8, open: false }])).run())
        .toMatchObject({ refused: [{ jobId: HOLD_JOB, reason: 'closed-elsewhere' }] });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should refuse an empty list after calls that ended completed', async () => {
    const { ledger } = makeHeldLedger({ end: 'completed' });
    try {
      expect(await sweepOver(ledger, listing([])).run()).toMatchObject({ refused: [{ jobId: HOLD_JOB, reason: 'contradicts-completed-effect' }] });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should treat an unreadable or failed read as no evidence', async () => {
    const { ledger } = makeHeldLedger();
    try {
      expect(await sweepOver(ledger, listing('unreadable')).run()).toMatchObject({ refused: [{ jobId: HOLD_JOB, reason: 'no-evidence' }] });
      expect(await sweepOver(ledger, async () => { throw new Error('offline'); }).run()).toMatchObject({ refused: [{ jobId: HOLD_JOB, reason: 'no-evidence' }] });
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should settle nothing when the run times out, and keep the hold', async () => {
    const { ledger } = makeHeldLedger();
    try {
      const warn = vi.fn();
      const list = vi.fn<AeepSettlementObserver['listForSettlement']>(() => new Promise(() => undefined));
      const fireAtOnce = (_ms: number, task: () => void) => { queueMicrotask(task); return { cancel: () => undefined }; };
      expect(await sweepOver(ledger, list, AFTER, { after: fireAtOnce, warn }).run()).toEqual({ kind: 'timeout' });
      expect(list.mock.calls[0]?.[2]?.aborted).toBe(true);
      expect(warn).toHaveBeenCalledWith({}, 'AEEP settlement sweep timed out; the holds it had not read stay in place');
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should answer busy while a run is still going, and not read twice', async () => {
    const { ledger } = makeHeldLedger();
    try {
      let answer: (value: []) => void = () => undefined;
      const list = vi.fn<AeepSettlementObserver['listForSettlement']>(() => new Promise(resolve => { answer = resolve; }));
      const sweep = sweepOver(ledger, list);
      const first = sweep.run();
      await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1); });
      expect(await sweep.run()).toEqual({ kind: 'busy' });
      answer([]);
      expect(await first).toMatchObject({ settled: [{ jobId: HOLD_JOB, outcome: 'did-not-land' }] });
      expect(list).toHaveBeenCalledTimes(1);
    } finally { ledger.close(); }
  });

  it('should report an unreadable ledger and settle nothing', async () => {
    const warn = vi.fn();
    const ledger = { listAeepRepairJobs: () => { throw new Error('locked'); }, lookupAeepDispatch: vi.fn(), readAeepEffect: vi.fn(), settleAeepEffect: vi.fn() };
    expect(await sweepOver(ledger, listing([]), AFTER, { warn }).run()).toEqual({ kind: 'ledger-unreadable' });
    expect(ledger.settleAeepEffect).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith({}, 'AEEP settlement sweep could not read the ledger, so it settled nothing this run');
  });

  it('should report a settlement write that fails and keep the hold', async () => {
    const { ledger } = makeHeldLedger();
    try {
      const warn = vi.fn();
      const failing = { listAeepRepairJobs: () => ledger.listAeepRepairJobs(), lookupAeepDispatch: (key: string) => ledger.lookupAeepDispatch(key),
        readAeepEffect: (key: string) => ledger.readAeepEffect(key), settleAeepEffect: () => { throw new Error('disk full'); } };
      expect(await sweepOver(failing, listing([]), AFTER, { warn }).run()).toEqual({ kind: 'swept', settled: [], refused: [], contradicted: [], failed: [HOLD_JOB], deferred: 0 });
      expect(warn).toHaveBeenCalledWith({ failed: [HOLD_JOB] }, 'AEEP settlement sweep could not write some settlements; those holds stay in place');
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should not read a key while a close on it may still be under way', async () => {
    const { ledger, dispatch } = makeHeldLedger({ revoke: false });
    try {
      const claimed = ledger.claimAeepClose(dispatch.key, 7, HOLD_START_MS + AEEP_PR_REPAIR_RUN_TIMEOUT_MS + 1, AEEP_PR_REPAIR_RUN_TIMEOUT_MS, AEEP_PR_REPAIR_RUN_TIMEOUT_MS);
      expect(claimed.kind).toBe('claimed');
      if (claimed.kind === 'claimed') expect(ledger.beginAeepClose(claimed.claim, HOLD_START_MS + AEEP_PR_REPAIR_RUN_TIMEOUT_MS + 2, AEEP_PR_REPAIR_RUN_TIMEOUT_MS)).toBe(true);
      ledger.revokeAeepFence(HOLD_TASK, 1, 'nonce-1', HOLD_END_MS);
      const list = listing([]);
      await sweepOver(ledger, list, AFTER + AEEP_PR_REPAIR_RUN_TIMEOUT_MS).run();
      expect(list).not.toHaveBeenCalled();
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should treat a read that answers only after the run timed out as no evidence', async () => {
    const { ledger } = makeHeldLedger();
    try {
      let answer: (value: []) => void = () => undefined;
      const list = vi.fn<AeepSettlementObserver['listForSettlement']>(() => new Promise(resolve => { answer = resolve; }));
      let fire: () => void = () => undefined;
      const sweep = sweepOver(ledger, list, AFTER, { after: (_ms, task) => { fire = task; return { cancel: () => undefined }; } });
      const run = sweep.run();
      await vi.waitFor(() => { expect(list).toHaveBeenCalledTimes(1); });
      fire();
      expect(await run).toEqual({ kind: 'timeout' });
      answer([]);
      await new Promise(resolve => setImmediate(resolve));
      expect(ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement sweep: a run with no evidence at all (issue #128)', () => {
  it('should warn about a lasting repository mismatch when every read in a run has no evidence', async () => {
    const { ledger } = makeManyHeldLedger(2);
    try {
      const warn = vi.fn();
      await sweepOver(ledger, listing('unreadable'), AFTER, { warn }).run();
      expect(warn).toHaveBeenCalledWith({ read: 2, repository: 'example/widgets' }, AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING);
      expect(AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING).toBe('AEEP settlement sweep read no held head this run; check that the repository setting matches the code host\'s spelling, letter case included, and that the repository was not renamed or transferred. A code host that was unavailable for the whole run, or a head with a full page of pull requests, gives the same warning');
    } finally { ledger.close(); }
  });

  it('should warn again on every later run while the mismatch lasts', async () => {
    const { ledger } = makeHeldLedger();
    try {
      const warn = vi.fn();
      const sweep = sweepOver(ledger, listing('unreadable'), AFTER, { warn });
      await sweep.run();
      await sweep.run();
      await sweep.run();
      expect(warn.mock.calls.filter(call => call[1] === AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING)).toEqual([
        [{ read: 1, repository: 'example/widgets' }, AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING],
        [{ read: 1, repository: 'example/widgets' }, AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING],
        [{ read: 1, repository: 'example/widgets' }, AEEP_SETTLEMENT_SWEEP_NO_EVIDENCE_WARNING]]);
    } finally { ledger.close(); }
  });

  it('should not warn when at least one read in the run had evidence', async () => {
    const { ledger, keys } = makeManyHeldLedger(2);
    try {
      const warn = vi.fn();
      const list = vi.fn<AeepSettlementObserver['listForSettlement']>(async (_repo, ref) => (ref === `refs/heads/aeep/${keys[0]}` ? 'unreadable' : []));
      expect(await sweepOver(ledger, list, AFTER, { warn }).run()).toMatchObject({ settled: [{ jobId: 'job-2', outcome: 'did-not-land' }], refused: [{ jobId: 'job-1', reason: 'no-evidence' }] });
      expect(warn).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should not warn when every read was refused for another reason', async () => {
    const { ledger } = makeHeldLedger();
    try {
      const warn = vi.fn();
      await sweepOver(ledger, listing([{ number: 7, open: true }]), AFTER, { warn }).run();
      expect(warn).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });

  it('should not warn when no key was held, so nothing was read', async () => {
    const { ledger } = makeHeldLedger({ revoke: false });
    try {
      const warn = vi.fn();
      await sweepOver(ledger, listing('unreadable'), AFTER, { warn }).run();
      expect(warn).not.toHaveBeenCalled();
    } finally { ledger.close(); }
  });
});

describe('AEEP settlement sweep: the cap and the order', () => {
  it('should read at most ten held keys a run by default', () => {
    expect(AEEP_SETTLEMENT_SWEEP_MAX_PER_RUN).toBe(10);
  });

  it('should read the ten oldest of eleven held keys first, report one deferred, and read the eleventh first on the next run', async () => {
    const { ledger, keys } = makeManyHeldLedger(11);
    try {
      const head = (n: number) => `refs/heads/aeep/${keys[n - 1]}`;
      // Keys 1 to 10 carry a pull request a person closed, which never settles; key 11 has none.
      const list = vi.fn<AeepSettlementObserver['listForSettlement']>(async (_repo, ref) => (ref === head(11) ? [] : [{ number: 8, open: false }]));
      const warn = vi.fn();
      const sweep = sweepOver(ledger, list, AFTER, { warn });
      const first = await sweep.run();
      expect(first).toMatchObject({ kind: 'swept', settled: [], deferred: 1 });
      expect(list.mock.calls.map(call => call[1])).toEqual([head(1), head(2), head(3), head(4), head(5), head(6), head(7), head(8), head(9), head(10)]);
      expect(warn).toHaveBeenCalledWith({ deferred: 1, maxPerRun: 10 }, 'AEEP settlement sweep left some held keys for later runs, least recently read first');
      list.mockClear();
      const second = await sweep.run();
      expect(list.mock.calls[0]?.[1]).toBe(head(11));
      expect(second).toMatchObject({ kind: 'swept', settled: [{ jobId: 'job-11', outcome: 'did-not-land' }], deferred: 1 });
      expect(ledger.statusAeepDispatch('job-11')?.revokedEffect).toBe('did-not-land');
      expect(ledger.statusAeepDispatch('job-1')?.revokedEffect).toBe('effect-may-be-in-flight');
    } finally { ledger.close(); }
  });

  it('should read a key first again when it left the held set for a run and came back, as if never read', async () => {
    const { ledger, keys } = makeManyHeldLedger(3);
    try {
      const head = (n: number) => `refs/heads/aeep/${keys[n - 1]}`;
      // Stands in for a close claim that is open on key 1 during the second run only.
      const hidden = new Set<string>();
      const leaving = { listAeepRepairJobs: () => ledger.listAeepRepairJobs().filter(job => !hidden.has(job.key)),
        lookupAeepDispatch: (key: string) => ledger.lookupAeepDispatch(key), readAeepEffect: (key: string) => ledger.readAeepEffect(key),
        settleAeepEffect: ledger.settleAeepEffect.bind(ledger) };
      const list = listing([{ number: 8, open: false }]);
      const sweep = sweepOver(leaving, list, AFTER, { maxPerRun: 1 });
      await sweep.run();
      hidden.add(keys[0] ?? '');
      await sweep.run();
      hidden.clear();
      await sweep.run();
      expect(list.mock.calls.map(call => call[1])).toEqual([head(1), head(2), head(1)]);
    } finally { ledger.close(); }
  });

  it('should rotate through keys that never settle instead of reading the same ones every run', async () => {
    const { ledger, keys } = makeManyHeldLedger(3);
    try {
      const head = (n: number) => `refs/heads/aeep/${keys[n - 1]}`;
      const list = listing([{ number: 8, open: false }]);
      const sweep = sweepOver(ledger, list, AFTER, { maxPerRun: 2 });
      await sweep.run();
      await sweep.run();
      await sweep.run();
      expect(list.mock.calls.map(call => call[1])).toEqual([head(1), head(2), head(3), head(1), head(2), head(3)]);
    } finally { ledger.close(); }
  });
});
