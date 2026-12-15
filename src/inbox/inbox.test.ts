import { describe, expect, it } from 'vitest';
import { buildInbox, countByKind } from './inbox';
import { makeMockHeldJob } from './__mocks__/makeMockHeldJob.mock';
import { makeMockPendingGate } from './__mocks__/makeMockPendingGate.mock';

describe('buildInbox', () => {
  it('should list an open gate with its ticket, plain title, ask and approve route when a gate is pending', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate(), workTitle: 'Login page times out' }], heldJobs: [] });

    expect(item).toEqual({
      kind: 'gate',
      ticket: 'DEF-1',
      title: 'Defect fix waits for a decision: Login page times out',
      asks: 'Approve or reject the proposed fix before the factory makes it.',
      since: '2026-12-01T08:00:00.000Z',
      gateId: 'defect-responder:DEF-1:abcd1234',
      expiresAt: '2026-12-04T08:00:00.000Z',
      actions: [
        { label: 'See what it asks', method: 'GET', route: '/gates/defect-responder%3ADEF-1%3Aabcd1234', token: 'GATE_APPROVE_TOKEN' },
        { label: 'Approve all and confirm', method: 'POST', route: '/gates/defect-responder%3ADEF-1%3Aabcd1234/approve', token: 'GATE_APPROVE_TOKEN' },
        { label: 'Reject all (a reason is needed)', method: 'POST', route: '/gates/defect-responder%3ADEF-1%3Aabcd1234/reject', token: 'GATE_APPROVE_TOKEN' },
      ],
    });
  });

  it('should ask for the final confirm when every item of the gate is decided', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate({ state: 'decided' }) }], heldJobs: [] });

    expect([item?.asks, item?.actions[1]?.route]).toEqual(['Every item has a decision. Confirm it so the run carries on.', '/gates/defect-responder%3ADEF-1%3Aabcd1234/confirm']);
  });

  it('should name the ticket in the title when the gate saved no resume point', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate() }], heldJobs: [] });

    expect(item?.title).toBe('Defect fix waits for a decision: the work for DEF-1');
  });

  it('should fall back to the item count and step name when the step is not a known one', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate({ workflowId: 'custom-flow', stepId: 'check' }) }], heldJobs: [] });

    expect([item?.title, item?.asks]).toEqual(['Workflow "custom-flow" waits for a decision: the work for DEF-1', 'Review 1 item at the "check" step, then approve or reject.']);
  });

  it('should list a quarantined run with its branch, reason and resume command when the ledger holds one', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob()] });

    expect(item).toEqual({
      kind: 'quarantined',
      ticket: 'ACME-7',
      title: 'Stopped and kept for a person: Add greet helper',
      asks: 'Find out why it stopped, fix the branch or the ticket, then run it again or close it.',
      since: '2026-12-01T09:30:00.000Z',
      branch: 'quarantine/acme-7',
      reason: 'tests failed 3 times',
      actions: [
        { label: 'How to look at a held branch', guide: 'docs/runbooks/quarantined-branch-triage.md' },
        { label: 'After fixing the branch, carry on from it', command: 'npm run factory -- resume --ticket <ticket file> --from quarantine/acme-7' },
      ],
    });
  });

  it('should mark a run held for change risk as held-for-risk', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ result: 'held (BLOCKED): change risk is high: touches auth; kept on quarantine/acme-7' })] });

    expect([item?.kind, item?.title, item?.reason]).toEqual(['held-for-risk', 'Held because the change looks risky: Add greet helper', 'change risk is high: touches auth']);
  });

  it('should use the ledger error and give no resume command when a run was parked with no result line', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ result: undefined, lastError: 'interrupted again after one re-queue' })] });

    expect([item?.reason, item?.branch, item?.actions.length]).toEqual(['interrupted again after one re-queue', undefined, 1]);
  });

  it('should leave out a held run whose only hold is a gate still in the inbox', () => {
    const items = buildInbox({ gates: [{ gate: makeMockPendingGate() }], heldJobs: [makeMockHeldJob({ result: 'held: paused at gate defect-responder:DEF-1:abcd1234' })] });

    expect(items.map((item) => item.kind)).toEqual(['gate']);
  });

  it('should put the oldest item first when gates and held runs are mixed', () => {
    const items = buildInbox({
      gates: [{ gate: makeMockPendingGate({ openedAt: '2026-12-02T08:00:00.000Z' }) }],
      heldJobs: [makeMockHeldJob({ key: 'ACME-9', updatedAt: '2026-12-03T08:00:00.000Z' }), makeMockHeldJob()],
    });

    expect(items.map((item) => item.ticket)).toEqual(['ACME-7', 'DEF-1', 'ACME-9']);
  });
});

describe('countByKind', () => {
  it('should count every kind with zero for the absent ones', () => {
    expect(countByKind(buildInbox({ gates: [{ gate: makeMockPendingGate() }], heldJobs: [] }))).toEqual({ gate: 1, quarantined: 0, 'held-for-risk': 0 });
  });
});
