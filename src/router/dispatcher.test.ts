import { describe, expect, it } from 'vitest';
import { SqliteDedupeStore } from '../dedupe/sqlite-dedupe';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import type { Handoff } from '../ports/workflow';
import { dispatch, type DispatcherDeps } from './dispatcher';
import { parseRoutingRules } from './rules';
import { makeMockChainCatalog, makeMockOneStepWorkflow } from './__mocks__/makeMockChainCatalog.mock';
import { makeMockLabelledWorkEvent } from './__mocks__/makeMockLabelledWorkEvent.mock';

const RULES = parseRoutingRules(
  JSON.stringify({
    version: 1,
    rules: [
      { id: 'defects', match: { kinds: ['defect'] }, workflow: 'triage-defect' },
      { id: 'fallback', match: {}, workflow: 'log-only', default: true },
    ],
  }),
  'rules.json',
);

const CATALOG = makeMockChainCatalog([makeMockOneStepWorkflow('triage-defect', ['defect']), makeMockOneStepWorkflow('open-ticket', ['ticket']), makeMockOneStepWorkflow('back-to-triage', ['defect'])]);

const TO_TICKET: Handoff = { toWorkflow: 'open-ticket', emitKind: 'ticket', hopLimit: 3, when: 'on_success' };

function deps(overrides: Partial<DispatcherDeps> = {}): DispatcherDeps {
  return {
    rules: RULES,
    catalog: CATALOG,
    dedupe: new SqliteDedupeStore(':memory:', { windowMinutes: 30, now: () => new Date('2026-10-22T09:00:00.000Z') }),
    logger: makeMockLogger(),
    handoffs: { 'triage-defect': TO_TICKET },
    now: () => new Date('2026-10-22T09:00:00.000Z'),
    ...overrides,
  };
}

describe('dispatch', () => {
  it('should run the routed workflow and hand off once when the first run succeeds', async () => {
    const outcome = await dispatch(makeMockLabelledWorkEvent(), deps());

    expect(outcome.trail).toEqual([
      { kind: 'routed', eventId: 'generic-json:chk-7', ruleId: 'defects', workflow: 'triage-defect' },
      { kind: 'ran', eventId: 'generic-json:chk-7', workflow: 'triage-defect', status: 'completed' },
      { kind: 'handoff', fromWorkflow: 'triage-defect', toWorkflow: 'open-ticket', eventId: 'generic-json:chk-7>open-ticket', hops: 1 },
      { kind: 'routed', eventId: 'generic-json:chk-7>open-ticket', ruleId: 'handoff', workflow: 'open-ticket' },
      { kind: 'ran', eventId: 'generic-json:chk-7>open-ticket', workflow: 'open-ticket', status: 'completed' },
    ]);
  });

  it('should drop the second event when it repeats a fingerprint inside the window', async () => {
    const shared = deps();
    await dispatch(makeMockLabelledWorkEvent(), shared);

    const outcome = await dispatch(makeMockLabelledWorkEvent({ id: 'generic-json:chk-8' }), shared);

    expect(outcome.trail).toEqual([{ kind: 'dropped_duplicate', eventId: 'generic-json:chk-8', firstEventId: 'generic-json:chk-7', duplicates: 1 }]);
  });

  it('should run the event again when the same event id holds the fingerprint after a restart', async () => {
    const shared = deps();
    await dispatch(makeMockLabelledWorkEvent(), shared);

    const outcome = await dispatch(makeMockLabelledWorkEvent(), shared);

    expect(outcome.trail[0]).toEqual({ kind: 'routed', eventId: 'generic-json:chk-7', ruleId: 'defects', workflow: 'triage-defect' });
  });

  it('should refuse a hand-off when the target workflow is already in the chain', async () => {
    const handoffs: Record<string, Handoff> = { 'triage-defect': TO_TICKET, 'open-ticket': { toWorkflow: 'triage-defect', emitKind: 'defect', hopLimit: 3, when: 'always' } };

    const outcome = await dispatch(makeMockLabelledWorkEvent(), deps({ handoffs }));

    expect(outcome.trail.at(-1)).toEqual({ kind: 'handoff_refused', fromWorkflow: 'open-ticket', toWorkflow: 'triage-defect', reason: 'cycle', hops: 2 });
  });

  it('should refuse a hand-off when it would pass the hop limit', async () => {
    const outcome = await dispatch(makeMockLabelledWorkEvent({ hops: 3 }), deps());

    expect(outcome.trail.at(-1)).toEqual({ kind: 'handoff_refused', fromWorkflow: 'triage-defect', toWorkflow: 'open-ticket', reason: 'hop_limit', hops: 4 });
  });

  it('should take the smaller limit when a later hand-off allows fewer hops', async () => {
    const handoffs: Record<string, Handoff> = { 'triage-defect': { ...TO_TICKET, hopLimit: 1 }, 'open-ticket': { toWorkflow: 'back-to-triage', emitKind: 'defect', hopLimit: 5, when: 'always' } };

    const outcome = await dispatch(makeMockLabelledWorkEvent(), deps({ handoffs }));

    expect(outcome.trail.at(-1)).toEqual({ kind: 'handoff_refused', fromWorkflow: 'open-ticket', toWorkflow: 'back-to-triage', reason: 'hop_limit', hops: 2 });
  });

  it('should log and stop when the default rule names log-only', async () => {
    const outcome = await dispatch(makeMockLabelledWorkEvent({ kind: 'signal' }), deps());

    expect(outcome.trail).toEqual([{ kind: 'logged', eventId: 'generic-json:chk-7', ruleId: 'fallback' }]);
  });

  it('should record the bucket and reason when a noise rule logs the event', async () => {
    const noise = parseRoutingRules(JSON.stringify({ version: 1, rules: [{ id: 'noise', bucket: 'noise', description: 'known flaky check', match: { kinds: ['signal'] }, workflow: 'log-only' }, { id: 'fallback', match: {}, workflow: 'log-only', default: true }] }), 'rules.json');

    const outcome = await dispatch(makeMockLabelledWorkEvent({ kind: 'signal' }), deps({ rules: noise }));

    expect(outcome.trail).toEqual([{ kind: 'logged', eventId: 'generic-json:chk-7', ruleId: 'noise', bucket: 'noise', reason: 'known flaky check' }]);
  });

  it('should reject the event before routing when it fails the neutral schema', async () => {
    const outcome = await dispatch(makeMockLabelledWorkEvent({ fingerprint: '' }), deps());

    expect(outcome.trail).toEqual([{ kind: 'rejected', eventId: 'generic-json:chk-7', issues: ['fingerprint: Too small: expected string to have >=1 characters'] }]);
  });

  it('should keep the correlation id and set the parent when it builds the handed-off event', async () => {
    const seen: string[] = [];
    const recordingCatalog = {
      run: async (name: string, event: Parameters<typeof CATALOG.run>[1], options: Parameters<typeof CATALOG.run>[2]) => {
        seen.push(`${name}|${event.correlationId}|${event.parentId ?? '-'}|${event.kind}|${event.hops}`);
        return CATALOG.run(name, event, options);
      },
    };

    await dispatch(makeMockLabelledWorkEvent(), deps({ catalog: recordingCatalog }));

    expect(seen).toEqual(['triage-defect|generic-json:chk-7|-|defect|0', 'open-ticket|generic-json:chk-7|generic-json:chk-7|ticket|1']);
  });
});

const QUIET_RULES = parseRoutingRules(
  JSON.stringify({
    version: 1,
    rules: [{ id: 'flaky', bucket: 'noise', description: 'known flaky check', match: {}, workflow: 'log-only', default: true, escalate: { after: 3, workflow: 'triage-defect' } }],
  }),
  'rules.json',
);

describe('dispatch quiet-rule safety net', () => {
  it('should log the first two sightings and run the escalation workflow once on the third', async () => {
    const shared = deps({ rules: QUIET_RULES, handoffs: {} });

    const first = await dispatch(makeMockLabelledWorkEvent({ id: 'generic-json:chk-1' }), shared);
    const second = await dispatch(makeMockLabelledWorkEvent({ id: 'generic-json:chk-2' }), shared);
    const third = await dispatch(makeMockLabelledWorkEvent({ id: 'generic-json:chk-3' }), shared);
    const fourth = await dispatch(makeMockLabelledWorkEvent({ id: 'generic-json:chk-4' }), shared);

    expect(first.trail).toEqual([{ kind: 'logged', eventId: 'generic-json:chk-1', ruleId: 'flaky', bucket: 'noise', reason: 'known flaky check' }]);
    expect(second.trail).toEqual([{ kind: 'dropped_duplicate', eventId: 'generic-json:chk-2', firstEventId: 'generic-json:chk-1', duplicates: 1 }]);
    expect(third.trail).toEqual([
      { kind: 'dropped_duplicate', eventId: 'generic-json:chk-3', firstEventId: 'generic-json:chk-1', duplicates: 2 },
      { kind: 'escalated', eventId: 'generic-json:chk-3', ruleId: 'flaky', workflow: 'triage-defect', seen: 3 },
      { kind: 'ran', eventId: 'generic-json:chk-3', workflow: 'triage-defect', status: 'completed' },
    ]);
    expect(fourth.trail).toEqual([{ kind: 'dropped_duplicate', eventId: 'generic-json:chk-4', firstEventId: 'generic-json:chk-1', duplicates: 3 }]);
  });
});
