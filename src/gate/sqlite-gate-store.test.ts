import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GateRefusedError } from '../ports/gate';
import { makeMockApprover, makeMockGateInput } from './__mocks__/makeMockGateInput.mock';
import { makeMockPlanGateInput } from './__mocks__/makeMockPlanGateInput.mock';
import { hashPayload } from './canonical';
import { SqliteGateStore } from './sqlite-gate-store';
import { GateNotFoundError } from './types';

const OPENED = new Date('2026-10-22T09:00:00.000Z');
const LATER = new Date('2026-10-23T09:00:01.000Z');

let clock = OPENED;
let store: SqliteGateStore | undefined;

function makeStore(dbPath = ':memory:'): SqliteGateStore {
  clock = OPENED;
  store = new SqliteGateStore(dbPath, { now: () => clock });
  return store;
}

afterEach(() => {
  store?.close();
  store = undefined;
});

describe('SqliteGateStore.open', () => {
  it('should save an open gate with an expiry from the policy when it is opened', async () => {
    const gate = await makeStore().open(makeMockGateInput());

    expect(gate).toMatchObject({ state: 'open', openedAt: '2026-10-22T09:00:00.000Z', expiresAt: '2026-10-23T09:00:00.000Z' });
  });

  it('should redact secrets in the payload before storing it when an item holds a token', async () => {
    const gate = await makeStore().open(makeMockGateInput({ items: [{ id: 'proposal', type: 'fix-proposal', payload: { title: 'call with token=abc123secret', confidence: 0.9 }, hash: '', origin: 'workflow' }] }));

    expect(gate.items[0]?.payload).toEqual({ title: 'call with token=[redacted]', confidence: 0.9 });
  });

  it('should store the hash of the redacted payload when the caller passes its own hash', async () => {
    const gate = await makeStore().open(makeMockGateInput({ items: [{ id: 'proposal', type: 'fix-proposal', payload: { title: 'Fix cache key', confidence: 0.9 }, hash: 'caller-hash', origin: 'workflow' }] }));

    expect(gate.items[0]?.hash).toBe(hashPayload({ title: 'Fix cache key', confidence: 0.9 }));
  });

  it('should refuse a gate when it has no items', async () => {
    await expect(makeStore().open(makeMockGateInput({ items: [] }))).rejects.toThrow(GateRefusedError);
  });
});

describe('SqliteGateStore decisions', () => {
  it('should move the gate to decided when every item is approved', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    const gate = await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'approve', itemId: 'proposal', reason: 'looks right' });

    expect(gate.state).toBe('decided');
  });

  it('should confirm the gate with the approver id and time when a named approver confirms', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());
    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'approve', itemId: 'proposal' });

    const gate = await gates.confirm('defect-responder:DEF-1:abcd1234', makeMockApprover());

    expect(gate).toMatchObject({ state: 'confirmed', confirmedBy: 'river.lead', confirmedAt: '2026-10-22T09:00:00.000Z' });
  });

  it('should refuse to confirm when an item has no decision yet', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    await expect(gates.confirm('defect-responder:DEF-1:abcd1234', makeMockApprover())).rejects.toThrow('every item needs a decision before confirming');
  });

  it('should refuse a decision when the approver lacks the required role', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    await expect(gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover({ roles: ['viewer'] }), { kind: 'approve', itemId: 'proposal' })).rejects.toThrow('approver lacks role gate-approver');
  });

  it('should move the gate to rejected when every item is rejected', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    const gate = await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'reject', itemId: 'proposal', reason: 'wrong file' });

    expect(gate.state).toBe('rejected');
  });

  it('should refuse a reject when no reason is given', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    await expect(gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'reject', itemId: 'proposal', reason: '  ' })).rejects.toThrow('reject needs a reason');
  });

  it('should refuse an add when the gate holds a work plan', async () => {
    const gates = makeStore();
    await gates.open(makeMockPlanGateInput());

    await expect(gates.decide('ticket-to-pr:PROJ-1:abcd1234', makeMockApprover(), { kind: 'add', payload: { steps: [], risks: [] }, reason: 'a second plan' })).rejects.toThrow('a work-plan gate holds one item; edit item plan instead of adding another');
  });

  it('should replace the payload and record both hashes when an item is edited', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'edit', itemId: 'proposal', payload: { title: 'Fix cache key per region', confidence: 0.9 }, reason: 'clearer title' });

    expect(await gates.audit('defect-responder:DEF-1:abcd1234')).toMatchObject([
      { decision: 'edit', beforeHash: hashPayload({ title: 'Fix cache key', confidence: 0.9 }), afterHash: hashPayload({ title: 'Fix cache key per region', confidence: 0.9 }), reason: 'clearer title' },
    ]);
  });

  it('should refuse the confirmation when the second-person rule applies and the confirmer edited', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput({ policy: { requiredApproverRole: 'gate-approver', expiresAfterHours: 24, requireSecondPerson: true } }));
    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'edit', itemId: 'proposal', payload: { title: 'Edited', confidence: 0.9 }, reason: 'tidy' });

    await expect(gates.confirm('defect-responder:DEF-1:abcd1234', makeMockApprover())).rejects.toThrow('the confirmer must differ from anyone who edited');
  });

  it('should add a human item with an empty before hash when a reviewer adds one', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'add', payload: { title: 'Also clear the cache', confidence: 0.5 }, reason: 'needed after deploy' });

    expect((await gates.audit('defect-responder:DEF-1:abcd1234'))[0]).toMatchObject({ decision: 'add', itemId: 'human-2', beforeHash: '' });
  });

  it('should write one reject entry per item when a batch is rejected', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput({ items: [
      { id: 'a', type: 'signal', payload: { title: 'one', confidence: 0.1 }, hash: '', origin: 'workflow' },
      { id: 'b', type: 'signal', payload: { title: 'two', confidence: 0.2 }, hash: '', origin: 'workflow' },
    ] }));

    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'batch_reject', itemIds: ['a', 'b'], reason: 'noise' });

    expect((await gates.audit('defect-responder:DEF-1:abcd1234')).map((entry) => `${entry.itemId}:${entry.decision}`)).toEqual(['a:reject', 'b:reject']);
  });

  it('should throw a not-found error when the gate does not exist', async () => {
    await expect(makeStore().decide('missing', makeMockApprover(), { kind: 'approve', itemId: 'proposal' })).rejects.toThrow(GateNotFoundError);
  });
});

describe('SqliteGateStore expiry', () => {
  it('should expire the gate and write a system entry when it is read after its expiry', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());
    clock = LATER;

    const gate = await gates.get('defect-responder:DEF-1:abcd1234');

    expect(gate?.state).toBe('expired');
    expect((await gates.audit('defect-responder:DEF-1:abcd1234'))[0]).toMatchObject({ who: 'system', decision: 'expire', itemId: 'defect-responder:DEF-1:abcd1234' });
  });

  it('should refuse a decision when the gate has expired', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());
    clock = LATER;

    await expect(gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'approve', itemId: 'proposal' })).rejects.toThrow('gate is expired');
  });

  it('should return the expired ids and drop them from the pending list when the sweep runs', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());
    clock = LATER;

    expect(await gates.expireDue()).toEqual(['defect-responder:DEF-1:abcd1234']);
    expect(await gates.listPending()).toEqual([]);
  });
});

describe('SqliteGateStore.answeredBetween', () => {
  it('should count gates a person answered and leave out an expiry when both happened in the window', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput({ id: 'g-1' }));
    await gates.open(makeMockGateInput({ id: 'g-2' }));
    await gates.decide('g-1', makeMockApprover(), { kind: 'approve', itemId: 'proposal' });
    await gates.confirm('g-1', makeMockApprover());
    clock = LATER;
    await gates.expireDue();

    expect(gates.answeredBetween('2026-10-01T00:00:00.000Z', '2026-11-01T00:00:00.000Z')).toBe(1);
  });
});

describe('SqliteGateStore listing and audit', () => {
  it('should list open and decided gates when some are pending', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput({ id: 'g-1' }));
    await gates.open(makeMockGateInput({ id: 'g-2' }));
    await gates.decide('g-2', makeMockApprover(), { kind: 'reject', itemId: 'proposal', reason: 'no' });

    expect((await gates.listPending()).map((gate) => gate.id)).toEqual(['g-1']);
  });

  it('should refuse to change or delete audit rows when something tries to edit the log', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'gate-audit-'));
    const dbPath = path.join(dir, 'gates.db');
    const gates = makeStore(dbPath);
    await gates.open(makeMockGateInput());
    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'approve', itemId: 'proposal' });
    const raw = new Database(dbPath);

    expect(() => raw.prepare("UPDATE gate_audit SET who = 'someone-else'").run()).toThrow('gate_audit is append-only');
    expect(() => raw.prepare('DELETE FROM gate_audit').run()).toThrow('gate_audit is append-only');
    raw.close();
  });

  it('should keep gates when the database file is opened again', async () => {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'gate-reopen-'));
    const dbPath = path.join(dir, 'gates.db');
    await makeStore(dbPath).open(makeMockGateInput());
    store?.close();

    const reopened = makeStore(dbPath);

    expect((await reopened.get('defect-responder:DEF-1:abcd1234'))?.state).toBe('open');
  });

  it('should let only the first caller claim the resume when a confirmed gate is claimed twice', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());
    await gates.decide('defect-responder:DEF-1:abcd1234', makeMockApprover(), { kind: 'approve', itemId: 'proposal' });
    await gates.confirm('defect-responder:DEF-1:abcd1234', makeMockApprover());

    expect(await gates.claimResume('defect-responder:DEF-1:abcd1234')).toBe(true);
    expect(await gates.claimResume('defect-responder:DEF-1:abcd1234')).toBe(false);
  });

  it('should refuse the resume claim when the gate is not confirmed', async () => {
    const gates = makeStore();
    await gates.open(makeMockGateInput());

    expect(await gates.claimResume('defect-responder:DEF-1:abcd1234')).toBe(false);
  });
});
