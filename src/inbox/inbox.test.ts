import { describe, expect, it } from 'vitest';
import { buildInbox, countByKind } from './inbox';
import { makeMockHeldJob } from './__mocks__/makeMockHeldJob.mock';
import { makeMockPendingGate } from './__mocks__/makeMockPendingGate.mock';

const RESUME_LABEL = "After fixing the branch, carry on from it (<ticket file> is a JSON file you write with the ticket's id, title, description and acceptanceCriteria; --job records the result against this item, so the item leaves this list)";

describe('buildInbox', () => {
  it('should list an open gate with its ticket, plain title, ask and readable routes when a gate is pending', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate(), workTitle: 'Login page times out' }], heldJobs: [] });

    expect(item).toEqual({
      id: 'defect-responder:DEF-1:abcd1234',
      kind: 'gate',
      ticket: 'DEF-1',
      title: 'Defect fix waits for a decision: Login page times out',
      asks: 'Approve or reject the proposed fix before the factory makes it.',
      since: '2026-12-01T08:00:00.000Z',
      gateId: 'defect-responder:DEF-1:abcd1234',
      gateStep: 'defect-responder/gate',
      expiresAt: '2026-12-04T08:00:00.000Z',
      actions: [
        { label: 'See what it asks', method: 'GET', route: '/gates/defect-responder:DEF-1:abcd1234', token: 'GATE_APPROVE_TOKEN' },
        { label: 'Approve all and confirm', method: 'POST', route: '/gates/defect-responder:DEF-1:abcd1234/approve', token: 'GATE_APPROVE_TOKEN' },
        { label: 'Reject all (send a JSON body with a "reason"; it is required)', method: 'POST', route: '/gates/defect-responder:DEF-1:abcd1234/reject', token: 'GATE_APPROVE_TOKEN' },
      ],
    });
  });

  it('should ask for the final confirm when every item of the gate is decided', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate({ state: 'decided' }) }], heldJobs: [] });

    expect([item?.asks, item?.actions[1]?.route]).toEqual(['Every item has a decision. Confirm it so the run carries on.', '/gates/defect-responder:DEF-1:abcd1234/confirm']);
  });

  it('should name the ticket in the title when the gate saved no resume point', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate() }], heldJobs: [] });

    expect(item?.title).toBe('Defect fix waits for a decision: the work for DEF-1');
  });

  it('should ask for the plan to be approved or edited, and say a reject ends the run, when a ticket plan waits', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate({ workflowId: 'ticket-to-pr', stepId: 'plan', correlationId: 'PROJ-1' }), workTitle: 'Add greet helper' }], heldJobs: [] });

    expect([item?.title, item?.asks]).toEqual(['Ticket waits for a decision: Add greet helper', 'Approve the plan, or edit it and confirm, before any code is written. Reject all with a reason asks for a new plan, and that one reject starts an agent run, while change requests are left (workflows.ticketToPr.plan.maxRevisions in factory.json); after that, a reject ends the run.']);
  });

  it('should still say a reject starts an agent run when every item of a plan gate is decided', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate({ workflowId: 'ticket-to-pr', stepId: 'plan', correlationId: 'PROJ-1', state: 'decided' }), workTitle: 'Add greet helper' }], heldJobs: [] });

    expect(item?.asks).toBe('Every item has a decision. Confirm it so the run carries on. Reject all instead asks for a new plan, and that one reject starts an agent run while change requests are left.');
  });

  it('should fall back to the item count and step name when the step is not a known one', () => {
    const [item] = buildInbox({ gates: [{ gate: makeMockPendingGate({ workflowId: 'custom-flow', stepId: 'check' }) }], heldJobs: [] });

    expect([item?.title, item?.asks]).toEqual(['Workflow "custom-flow" waits for a decision: the work for DEF-1', 'Review 1 item at the "check" step, then approve or reject.']);
  });

  it('should list a quarantined run with its branch, reason and resume command when the ledger holds one', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob()] });

    expect(item).toEqual({
      id: 'job-1',
      kind: 'quarantined',
      ticket: 'ACME-7',
      title: 'Stopped and kept for a person: Add greet helper',
      asks: 'Find out why it stopped, fix the branch or the ticket, then run it again or close it.',
      since: '2026-12-01T09:30:00.000Z',
      branches: ['quarantine/acme-7'],
      reason: 'tests failed 3 times',
      actions: [
        { label: 'How to look at a held branch', guide: 'runbooks/quarantined-branch-triage.md' },
        { label: RESUME_LABEL, command: 'npm run factory -- resume --ticket <ticket file> --from quarantine/acme-7 --job ACME-7' },
      ],
    });
  });

  it('should mark a run held for change risk by its CHANGE_RISK_HELD fault code', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ result: 'held (CHANGE_RISK_HELD): change risk is high: touches auth; kept on quarantine/acme-7' })] });

    expect([item?.kind, item?.title, item?.reason]).toEqual(['held-for-risk', 'Held because the change looks risky: Add greet helper', 'change risk is high: touches auth']);
  });

  it('should list every held run of a job when its result line joins two runs', () => {
    const [item] = buildInbox({
      gates: [],
      heldJobs: [makeMockHeldJob({ result: 'pull request https://example.test/pr/1 | held (VERIFY_FAILING): tests failed; kept on quarantine/a | held (CHANGE_RISK_HELD): change risk is high: auth; kept on quarantine/b' })],
    });

    expect([item?.kind, item?.reason, item?.branches, item?.actions.map((action) => action.command)]).toEqual([
      'quarantined',
      'tests failed; change risk is high: auth',
      ['quarantine/a', 'quarantine/b'],
      [undefined, 'npm run factory -- resume --ticket <ticket file> --from quarantine/a --job ACME-7', 'npm run factory -- resume --ticket <ticket file> --from quarantine/b --job ACME-7'],
    ]);
  });

  it('should pass an event job key to the resume command when the job came from a source event', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ key: 'tracker:ACME-7' })] });

    expect(item?.actions[1]?.command).toBe('npm run factory -- resume --ticket <ticket file> --from quarantine/acme-7 --job tracker:ACME-7');
  });

  it('should leave --job out of the resume command when the job key is not safe to put in a command', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ key: 'ACME 7; rm' })] });

    expect(item?.actions[1]?.command).toBe('npm run factory -- resume --ticket <ticket file> --from quarantine/acme-7');
  });

  it('should use the ledger error and give no resume command when a run was parked with no result line', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ result: undefined, lastError: 'interrupted again after one re-queue' })] });

    expect([item?.reason, item?.branches, item?.actions.length]).toEqual(['interrupted again after one re-queue', undefined, 1]);
  });

  it('should leave out a held run whose only hold is a gate that is still pending', () => {
    const items = buildInbox({ gates: [{ gate: makeMockPendingGate() }], heldJobs: [makeMockHeldJob({ result: 'held (GATE_WAITING): paused at gate defect-responder:DEF-1:abcd1234' })] });

    expect(items.map((item) => item.kind)).toEqual(['gate']);
  });

  it('should leave out a held run whose only hold is a gate that is no longer pending', () => {
    expect(buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ result: 'held (GATE_WAITING): paused at gate defect-responder:DEF-1:abcd1234' })] })).toEqual([]);
  });

  it('should keep a held run when one run paused at a gate and another was quarantined', () => {
    const [item] = buildInbox({ gates: [], heldJobs: [makeMockHeldJob({ result: 'held (GATE_WAITING): paused at gate g1 | held (VERIFY_FAILING): tests failed; kept on quarantine/acme-7' })] });

    expect([item?.reason, item?.branches]).toEqual(['tests failed', ['quarantine/acme-7']]);
  });

  it('should put the oldest item first when gates and held runs are mixed', () => {
    const items = buildInbox({
      gates: [{ gate: makeMockPendingGate({ openedAt: '2026-12-02T08:00:00.000Z' }) }],
      heldJobs: [makeMockHeldJob({ id: 'job-9', key: 'ACME-9', updatedAt: '2026-12-03T08:00:00.000Z' }), makeMockHeldJob()],
    });

    expect(items.map((item) => item.ticket)).toEqual(['ACME-7', 'DEF-1', 'ACME-9']);
  });
});

describe('countByKind', () => {
  it('should count every kind with zero for the absent ones', () => {
    expect(countByKind(buildInbox({ gates: [{ gate: makeMockPendingGate() }], heldJobs: [] }))).toEqual({ gate: 1, quarantined: 0, 'held-for-risk': 0 });
  });
});
