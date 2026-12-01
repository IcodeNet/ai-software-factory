import { describe, expect, it, vi } from 'vitest';
import { makeMockApprover } from '../gate/__mocks__/makeMockGateInput.mock';
import { resumeFromGate } from '../gate/resume';
import { SqliteGateStore } from '../gate/sqlite-gate-store';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { GateRefusedError } from '../ports/gate';
import { RiskSignalStore } from '../risk/signal-store';
import { FixedPullSource, LOW_SCORE, makeMockRiskCaptureDeps, makeMockSignalEvent, SUPPLIER_SCORE, UNCLEAR_SCORE } from './__mocks__/makeMockRiskCaptureDeps.mock';
import { InMemoryTicket, ScriptedModel } from './defect-responder-fakes';
import { confirmTicketCreation, draftBody, pendingTicketCount, riskCaptureFactory, riskScanEvent, runRiskCapture, type CreateOutput, type ScoreOutput } from './risk-capture';
import { MOCK_RISK_TEMPLATE } from './__mocks__/makeMockRiskCaptureDeps.mock';

const NOW = () => new Date('2026-10-14T10:00:00.000Z');
const QUERY = { project: 'acme-widgets', from: '2026-10-01T00:00:00.000Z', to: '2026-10-14T00:00:00.000Z' };
const EVENT = riskScanEvent(QUERY, '2026-10-14T09:30:00.000Z');
const OPTIONS = { logger: makeMockLogger() };
const REVIEWER = makeMockApprover({ id: 'casey.reviewer' });

function stores() {
  return { gates: new SqliteGateStore(':memory:', { now: NOW }), store: new RiskSignalStore(':memory:', { now: NOW }) };
}

describe('runRiskCapture', () => {
  it('should pause at the signal-review gate with masked signals when the scan finds signals', async () => {
    const { gates, store } = stores();
    const result = await runRiskCapture(EVENT, makeMockRiskCaptureDeps({ gates, store }), OPTIONS);

    expect(result).toMatchObject({ status: 'paused', stepId: 'signal-review' });
    const gate = await gates.get(result.status === 'paused' ? result.gateId : '');
    expect(gate?.items.map((item) => item.id)).toEqual(['sig-1', 'sig-2']);
    expect(JSON.stringify(gate?.items)).not.toContain('ops@supplier.example.test');
    expect(JSON.stringify(gate?.items)).not.toContain('7946 0958');
  });

  it('should store only masked excerpts when signals are collected', async () => {
    const { gates, store } = stores();
    await runRiskCapture(EVENT, makeMockRiskCaptureDeps({ gates, store }), OPTIONS);

    expect(store.list('acme-widgets')[0]?.excerpt).toBe('The casing supplier for Acme Widgets ships three weeks late. Call [redacted] or [redacted].');
  });

  it('should block without reading any source when the project is not on the allow-list', async () => {
    const source = new FixedPullSource([makeMockSignalEvent()]);
    const result = await runRiskCapture(EVENT, makeMockRiskCaptureDeps({ projects: ['other-project'], sources: [source] }), OPTIONS);

    expect(result).toMatchObject({ status: 'blocked', stepId: 'scan', reason: 'project acme-widgets is not on the risk allow-list' });
    expect(source.queries).toEqual([]);
  });

  it('should skip when the scan finds no signals', async () => {
    const result = await runRiskCapture(EVENT, makeMockRiskCaptureDeps({ sources: [new FixedPullSource([])] }), OPTIONS);

    expect(result).toMatchObject({ status: 'skipped', stepId: 'scan', reason: 'no signals for acme-widgets in the window' });
  });

  it('should pass only signal events on when a source returns other kinds', async () => {
    const { gates, store } = stores();
    const source = new FixedPullSource([makeMockSignalEvent(), makeMockSignalEvent({ id: 'tkt-1', kind: 'ticket' })]);
    const result = await runRiskCapture(EVENT, makeMockRiskCaptureDeps({ gates, store, sources: [source] }), OPTIONS);

    const gate = await gates.get(result.status === 'paused' ? result.gateId : '');
    expect(gate?.items.map((item) => item.id)).toEqual(['sig-1']);
  });
});

describe('risk-capture across both gates', () => {
  it('should pause at the ticket-review gate when the signal-review gate is confirmed and resumed', async () => {
    const { gates, store } = stores();
    const deps = makeMockRiskCaptureDeps({ gates, store });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const signalGateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(signalGateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.decide(signalGateId, REVIEWER, { kind: 'reject', itemId: 'sig-2', reason: 'duplicate of sig-1' });
    await gates.confirm(signalGateId, REVIEWER);

    const second = await resumeFromGate(signalGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    expect(second).toMatchObject({ status: 'resumed', fromStep: 'score', result: { status: 'paused', stepId: 'ticket-review' } });
  });

  it('should hold the run at score, not lose it, when the model provider is down', async () => {
    const { gates, store } = stores();
    const down = { complete: vi.fn(async () => Promise.reject(new Error('could not connect to the model'))) };
    const deps = makeMockRiskCaptureDeps({ gates, store, model: down });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const signalGateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(signalGateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.decide(signalGateId, REVIEWER, { kind: 'reject', itemId: 'sig-2', reason: 'duplicate of sig-1' });
    await gates.confirm(signalGateId, REVIEWER);

    const second = await resumeFromGate(signalGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    expect(second).toMatchObject({ status: 'resumed', fromStep: 'score', result: { status: 'quarantined', stepId: 'score' } });
    expect(down.complete).toHaveBeenCalledTimes(2);
  });

  it('should create one ticket per accepted draft when the ticket-review gate is confirmed and resumed', async () => {
    const { gates, store } = stores();
    const ticket = new InMemoryTicket();
    const deps = makeMockRiskCaptureDeps({ gates, store, ticket });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const signalGateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(signalGateId, REVIEWER, { kind: 'batch_reject', itemIds: ['sig-2'], reason: 'duplicate' });
    await gates.decide(signalGateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.confirm(signalGateId, REVIEWER);
    const second = await resumeFromGate(signalGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });
    const ticketGateId = second.status === 'resumed' && second.result.status === 'paused' ? second.result.gateId : '';
    await gates.decide(ticketGateId, REVIEWER, { kind: 'approve', itemId: 'draft-sig-1' });
    await confirmTicketCreation(gates, store, ticketGateId, REVIEWER, 1);

    const third = await resumeFromGate(ticketGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    expect(third).toMatchObject({ status: 'resumed', fromStep: 'create', result: { status: 'completed' } });
    const outputs = third.status === 'resumed' && third.result.status === 'completed' ? third.result.outputs : {};
    expect(outputs['create'] as CreateOutput).toEqual({ created: [{ signalId: 'sig-1', ref: 'MEM-1', url: 'https://tracker.example.test/MEM-1' }], failed: [] });
    expect(ticket.created.map((draft) => draft.title)).toEqual(['Risk: Casing supplier delay']);
  });

  it('should score a signal a reviewer edited using the edited text when the gate is resumed', async () => {
    const { gates, store } = stores();
    const model = new ScriptedModel([SUPPLIER_SCORE]);
    const deps = makeMockRiskCaptureDeps({ gates, store, model });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const gateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(gateId, REVIEWER, { kind: 'edit', itemId: 'sig-1', payload: { title: 'Casing slip confirmed', excerpt: 'Supplier confirmed a three week slip.', source: 'file' }, reason: 'clearer wording' });
    await gates.decide(gateId, REVIEWER, { kind: 'reject', itemId: 'sig-2', reason: 'duplicate' });
    await gates.confirm(gateId, REVIEWER);

    await resumeFromGate(gateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    expect(model.prompts).toHaveLength(1);
    expect(model.prompts[0]).toContain('Excerpt: Supplier confirmed a three week slip.');
  });

  it('should score a signal a reviewer added when the gate is resumed', async () => {
    const { gates, store } = stores();
    const deps = makeMockRiskCaptureDeps({ gates, store, sources: [new FixedPullSource([makeMockSignalEvent()])] });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const gateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(gateId, REVIEWER, { kind: 'add', payload: { title: 'Test rig booked twice', excerpt: 'Two teams booked the only test rig for the same week.' }, reason: 'heard in the hallway' });
    await gates.decide(gateId, REVIEWER, { kind: 'reject', itemId: 'sig-1', reason: 'not a risk' });
    await gates.confirm(gateId, REVIEWER);

    const resumed = await resumeFromGate(gateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    const outputs = resumed.status === 'resumed' && resumed.result.status !== 'not_triggered' ? resumed.result.outputs : {};
    expect((outputs['score'] as ScoreOutput).scored.map((item) => item.signal.id)).toEqual(['human-2']);
  });

  it('should draft an unclear score as unclear when the model is not confident', async () => {
    const { gates, store } = stores();
    const deps = makeMockRiskCaptureDeps({ gates, store, model: new ScriptedModel([UNCLEAR_SCORE]), sources: [new FixedPullSource([makeMockSignalEvent()])] });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const gateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(gateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.confirm(gateId, REVIEWER);

    const resumed = await resumeFromGate(gateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    const outputs = resumed.status === 'resumed' && resumed.result.status !== 'not_triggered' ? resumed.result.outputs : {};
    expect((outputs['score'] as ScoreOutput).scored[0]?.score).toEqual({ status: 'unclear', signalId: 'sig-1', reasons: ['confidence 0.30 is below 0.60'], provider: 'scripted' });
  });

  it('should leave a signal out of drafting when its score is below the minimum', async () => {
    const { gates, store } = stores();
    const deps = makeMockRiskCaptureDeps({ gates, store, minScore: 5, model: new ScriptedModel([LOW_SCORE]), sources: [new FixedPullSource([makeMockSignalEvent()])] });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const gateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(gateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.confirm(gateId, REVIEWER);

    const resumed = await resumeFromGate(gateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    expect(resumed).toMatchObject({ status: 'resumed', result: { status: 'skipped', stepId: 'draft', reason: 'no signal reached the draft step' } });
  });

  it('should record scan, score, draft, confirm and create in the risk audit when a run completes', async () => {
    const { gates, store } = stores();
    const deps = makeMockRiskCaptureDeps({ gates, store, sources: [new FixedPullSource([makeMockSignalEvent()])] });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const signalGateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(signalGateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.confirm(signalGateId, REVIEWER);
    const second = await resumeFromGate(signalGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });
    const ticketGateId = second.status === 'resumed' && second.result.status === 'paused' ? second.result.gateId : '';
    await gates.decide(ticketGateId, REVIEWER, { kind: 'approve', itemId: 'draft-sig-1' });
    await confirmTicketCreation(gates, store, ticketGateId, REVIEWER, 1);
    await resumeFromGate(ticketGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });

    expect(store.audit(EVENT.correlationId).map((entry) => `${entry.who} ${entry.action} ${entry.subject}`)).toEqual([
      'system scan acme-widgets',
      'system score sig-1',
      'system draft sig-1',
      `casey.reviewer confirm ${ticketGateId}`,
      'system create MEM-1',
    ]);
  });
});

describe('confirmTicketCreation', () => {
  it('should refuse when the answered count differs from the drafts that would be created', async () => {
    const { gates, store } = stores();
    const deps = makeMockRiskCaptureDeps({ gates, store });
    const first = await runRiskCapture(EVENT, deps, OPTIONS);
    const signalGateId = first.status === 'paused' ? first.gateId : '';
    await gates.decide(signalGateId, REVIEWER, { kind: 'approve', itemId: 'sig-1' });
    await gates.decide(signalGateId, REVIEWER, { kind: 'approve', itemId: 'sig-2' });
    await gates.confirm(signalGateId, REVIEWER);
    const second = await resumeFromGate(signalGateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: OPTIONS });
    const ticketGateId = second.status === 'resumed' && second.result.status === 'paused' ? second.result.gateId : '';
    await gates.decide(ticketGateId, REVIEWER, { kind: 'approve', itemId: 'draft-sig-1' });
    await gates.decide(ticketGateId, REVIEWER, { kind: 'reject', itemId: 'draft-sig-2', reason: 'same risk as sig-1' });

    await expect(confirmTicketCreation(gates, store, ticketGateId, REVIEWER, 2)).rejects.toThrow(GateRefusedError);
    expect(await pendingTicketCount(gates, ticketGateId)).toMatchObject({ count: 1, question: 'Create 1 ticket?' });
  });

  it('should refuse when the gate is a signal-review gate', async () => {
    const { gates, store } = stores();
    const first = await runRiskCapture(EVENT, makeMockRiskCaptureDeps({ gates, store }), OPTIONS);
    const signalGateId = first.status === 'paused' ? first.gateId : '';

    await expect(confirmTicketCreation(gates, store, signalGateId, REVIEWER, 2)).rejects.toThrow('not a ticket-review gate');
  });
});

describe('draftBody', () => {
  it('should render one section per marked field and the criteria when values are given', () => {
    expect(draftBody(MOCK_RISK_TEMPLATE, { category: 'supplier', priority: 'high', evidence: 'Supplier slip.' })).toBe(
      '## Category\nsupplier\n\n## Priority\nhigh\n\n## Evidence\nSupplier slip.\n\n## Acceptance criteria\n- [ ] An owner is named for this risk\n- [ ] A mitigation or acceptance decision is recorded',
    );
  });
});
