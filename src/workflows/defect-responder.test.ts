import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMockApprover } from '../gate/__mocks__/makeMockGateInput.mock';
import { resumeFromGate } from '../gate/resume';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { CITED_DIAGNOSIS, makeMockDefectEvent, makeMockDefectResponderDeps, MOCK_HITS, UNCITED_DIAGNOSIS, UNSURE_CITED_DIAGNOSIS } from './__mocks__/makeMockDefectResponderDeps.mock';
import { assertInsideRepo, checkDiagnosis, defectResponderFactory, extractJson, hypothesisTemperature, pickHypothesis, runDefectResponder, WorktreeEscapeError, type DefectFix } from './defect-responder';
import { FixedRetriever, InMemoryNotify, InMemoryTicket, ScriptedModel } from './defect-responder-fakes';

vi.mock('../lib/untrusted-text', async (importOriginal) => (await import('../lib/__mocks__/makeMockUntrustedText.mock.js')).withFixedNonce(await importOriginal()));

const OPTIONS = { logger: makeMockLogger() };

let gates: SqliteGateStore | undefined;

function makeGates(): SqliteGateStore {
  gates = new SqliteGateStore(':memory:');
  return gates;
}

function makeFix(): DefectFix & { run: ReturnType<typeof vi.fn> } {
  return { run: vi.fn(async () => ({ status: 'branch_pushed' as const, ticketId: 'DEF-1', attempts: 1, branch: 'ai-factory/def-1' })) };
}

afterEach(() => {
  gates?.close();
  gates = undefined;
});

describe('checkDiagnosis', () => {
  it('should accept the diagnosis and resolve citations when every claim cites a hit or is a hypothesis', () => {
    expect(checkDiagnosis(JSON.parse(CITED_DIAGNOSIS), MOCK_HITS)).toMatchObject({ ok: true, cited: ['runbooks/cache.md:10-39', 'lesson:ep-7'] });
  });

  it('should reject the diagnosis when a claim has no citation and is not a hypothesis', () => {
    expect(checkDiagnosis(JSON.parse(UNCITED_DIAGNOSIS), MOCK_HITS)).toEqual({ ok: false, reason: '1 claim(s) have no citation and are not marked hypothesis' });
  });

  it('should reject the diagnosis when it cites a hit number that was not retrieved', () => {
    const raw = { summary: 's', claims: [{ text: 'c', citations: [9] }], proposal: 'p', files: [], confidence: 0.5 };

    expect(checkDiagnosis(raw, MOCK_HITS)).toEqual({ ok: false, reason: 'diagnosis cites hits that were not retrieved: 9' });
  });

  it('should renumber claim citations to match the sources list when the model skips a hit', () => {
    const raw = { summary: 's', claims: [{ text: 'c', citations: [2] }], proposal: 'p', files: [], confidence: 0.5 };

    expect(checkDiagnosis(raw, MOCK_HITS)).toMatchObject({ ok: true, cited: ['lesson:ep-7'], diagnosis: { claims: [{ citations: [1] }] } });
  });

  it('should drop file names that leave the repo when the model lists them', () => {
    const raw = { summary: 's', claims: [{ text: 'c', citations: [1] }], proposal: 'p', files: ['src/a.ts', '../../etc/hosts'], confidence: 0.5 };

    expect(checkDiagnosis(raw, MOCK_HITS)).toMatchObject({ ok: true, diagnosis: { files: ['src/a.ts'] } });
  });
});

describe('extractJson', () => {
  it('should read the object when the model wraps it in a fenced block', () => {
    expect(extractJson('Here:\n```json\n{"a":1}\n```')).toEqual({ a: 1 });
  });
});

describe('runDefectResponder', () => {
  it('should fence the reported title and body as untrusted when it asks the model', async () => {
    const model = new ScriptedModel([CITED_DIAGNOSIS]);

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model }), OPTIONS);

    expect(model.prompts[0]).toContain('<<<UNTRUSTED-n0nce000 defect report\nDefect: Stale prices shown after region switch\nDetails: Customers in the north region see south region prices from the cache.');
  });

  it('should not trigger when the event is a ticket', async () => {
    const result = await runDefectResponder(makeMockDefectEvent({ kind: 'ticket' }), makeMockDefectResponderDeps(), OPTIONS);

    expect(result.status).toBe('not_triggered');
  });

  it('should post a cited suggestion and stop without a fix when it is suggest-only', async () => {
    const notify = new InMemoryNotify();

    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ notify }), OPTIONS);

    expect(result).toMatchObject({ status: 'completed', outputs: { gate: { status: 'not_needed' }, fix: { status: 'not_attempted' } } });
    expect(notify.sent[0]?.body).toContain('[1] runbooks/cache.md:10-39');
    expect(notify.sent[0]?.body).toContain('Suggested owner: @example-org/pricing via static');
  });

  it('should hold the notice back when quiet and the diagnosis is below the fix threshold', async () => {
    const notify = new InMemoryNotify();

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ notify, notifyQuiet: true, model: new ScriptedModel([UNSURE_CITED_DIAGNOSIS]) }), OPTIONS);

    expect(notify.sent).toEqual([]);
  });

  it('should still post when quiet and the diagnosis is confident enough to act on', async () => {
    const notify = new InMemoryNotify();

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ notify, notifyQuiet: true }), OPTIONS);

    expect(notify.sent).toHaveLength(1);
  });

  it('should ask for several diagnoses and keep the most confident cited one when hypotheses is above one', async () => {
    const model = new ScriptedModel([UNCITED_DIAGNOSIS, UNSURE_CITED_DIAGNOSIS, CITED_DIAGNOSIS]);
    const notify = new InMemoryNotify();

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model, notify, notifyQuiet: true, hypotheses: 3 }), OPTIONS);

    expect(model.prompts).toHaveLength(3);
    expect(notify.sent).toHaveLength(1);
  });

  it('should quarantine after every attempt when none of several tries cites the evidence', async () => {
    const model = new ScriptedModel([UNCITED_DIAGNOSIS]);

    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model, hypotheses: 2 }), OPTIONS);

    expect(result.status).toBe('quarantined');
    expect(model.prompts).toHaveLength(4);
  });

  it('should hold the defect for a person, not drop it, when the model provider is down', async () => {
    const down = { complete: vi.fn(async () => Promise.reject(new Error('could not connect to the model at http://127.0.0.1:9'))) };
    const notify = new InMemoryNotify();

    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model: down, notify }), OPTIONS);

    expect(result.status).toBe('quarantined');
    expect(down.complete).toHaveBeenCalledTimes(2);
    expect(notify.sent).toEqual([]);
  });

  it('should comment on the ticket when a ticket port and a ref are given', async () => {
    const ticket = new InMemoryTicket();

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ ticket, ticketRefFor: (event) => event.id }), OPTIONS);

    expect(ticket.comments.map((comment) => comment.ref)).toEqual(['DEF-1']);
  });

  it('should quarantine at diagnose when every model reply is uncited', async () => {
    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model: new ScriptedModel([UNCITED_DIAGNOSIS]) }), OPTIONS);

    expect(result).toMatchObject({ status: 'quarantined', stepId: 'diagnose', attempts: 2 });
  });

  it('should accept the second reply when the first diagnosis is uncited', async () => {
    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model: new ScriptedModel([UNCITED_DIAGNOSIS, CITED_DIAGNOSIS]) }), OPTIONS);

    expect(result.status).toBe('completed');
  });

  it('should skip when retrieval finds nothing to cite', async () => {
    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ retriever: new FixedRetriever([]) }), OPTIONS);

    expect(result).toMatchObject({ status: 'skipped', stepId: 'retrieve' });
  });

  it('should report an unknown owner in the suggestion when no resolver answers', async () => {
    const notify = new InMemoryNotify();

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ notify, owners: [] }), OPTIONS);

    expect(notify.sent[0]?.body).toContain('Owner: unknown (no owner resolvers are configured; tried none).');
  });

  it('should never send the raw source payload to the model', async () => {
    const model = new ScriptedModel([CITED_DIAGNOSIS]);

    await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ model }), OPTIONS);

    expect(model.prompts[0]).not.toContain('never-seen');
  });

  it('should not open a gate when confidence is below the fix threshold', async () => {
    const fix = makeFix();

    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ gates: makeGates(), fix, fixConfidence: 0.95 }), OPTIONS);

    expect(result).toMatchObject({ status: 'completed', outputs: { gate: { status: 'not_needed', reason: 'confidence 0.90 is below the fix threshold 0.95' } } });
    expect(fix.run).not.toHaveBeenCalled();
  });

  it('should pause at a gate and not fix when confidence meets the threshold', async () => {
    const fix = makeFix();

    const result = await runDefectResponder(makeMockDefectEvent(), makeMockDefectResponderDeps({ gates: makeGates(), fix }), OPTIONS);

    expect(result).toMatchObject({ status: 'paused', stepId: 'gate' });
    expect(fix.run).not.toHaveBeenCalled();
  });

  it('should run the fix with the proposal when the gate is confirmed and the run resumes', async () => {
    const fix = makeFix();
    const store = makeGates();
    const deps = makeMockDefectResponderDeps({ gates: store, fix });
    const paused = await runDefectResponder(makeMockDefectEvent(), deps, OPTIONS);
    const gateId = paused.status === 'paused' ? paused.gateId : '';
    await store.decide(gateId, makeMockApprover(), { kind: 'approve', itemId: 'proposal' });
    await store.confirm(gateId, makeMockApprover());

    const resumed = await resumeFromGate(gateId, { store, runtimeFor: defectResponderFactory(deps), options: OPTIONS });

    expect(resumed).toMatchObject({ status: 'resumed', fromStep: 'fix', result: { status: 'completed', outputs: { fix: { status: 'attempted', outcome: { status: 'branch_pushed' } } } } });
    expect(fix.run).toHaveBeenCalledWith(expect.objectContaining({ id: 'DEF-1', title: 'Fix: Stale prices shown after region switch' }));
  });

  it('should not fix when the reviewer rejects the proposal', async () => {
    const fix = makeFix();
    const store = makeGates();
    const deps = makeMockDefectResponderDeps({ gates: store, fix });
    const paused = await runDefectResponder(makeMockDefectEvent(), deps, OPTIONS);
    const gateId = paused.status === 'paused' ? paused.gateId : '';
    await store.decide(gateId, makeMockApprover(), { kind: 'reject', itemId: 'proposal', reason: 'wrong file' });

    const resumed = await resumeFromGate(gateId, { store, runtimeFor: defectResponderFactory(deps), options: OPTIONS });

    expect(resumed).toEqual({ status: 'not_confirmed', gateId, state: 'rejected' });
    expect(fix.run).not.toHaveBeenCalled();
  });
});

describe('assertInsideRepo', () => {
  it('should throw when the worktree path is outside the repo', () => {
    expect(() => assertInsideRepo('/repo', '/tmp/elsewhere')).toThrow(WorktreeEscapeError);
  });

  it('should pass when the worktree path is under the repo', () => {
    expect(() => assertInsideRepo('/repo', '/repo/.scion/agents/def-1')).not.toThrow();
  });
});

describe('pickHypothesis', () => {
  it('should prefer more cited sources when two diagnoses are equally confident', () => {
    const one = { diagnosis: { confidence: 0.9 }, cited: ['a'] };
    const two = { diagnosis: { confidence: 0.9 }, cited: ['a', 'b'] };

    expect(pickHypothesis([one, two])).toBe(two);
  });

  it('should keep the earlier try when confidence and sources are equal', () => {
    const one = { diagnosis: { confidence: 0.9 }, cited: ['a'] };
    const two = { diagnosis: { confidence: 0.9 }, cited: ['b'] };

    expect(pickHypothesis([one, two])).toBe(one);
  });

  it('should return nothing when no diagnosis was accepted', () => {
    expect(pickHypothesis([])).toBeUndefined();
  });
});

describe('hypothesisTemperature', () => {
  it('should keep the first try at 0.1 and spread later tries up to 1', () => {
    expect([hypothesisTemperature(0), hypothesisTemperature(1), hypothesisTemperature(4)]).toEqual([0.1, 0.35, 1]);
  });
});
