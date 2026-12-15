import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { InboxItem } from './inbox';
import { WaitingPanel } from './waiting-panel';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const HELD: InboxItem = {
  id: 'job-1',
  kind: 'quarantined',
  ticket: 'ACME-7',
  title: 'Stopped and kept for a person: Add greet helper',
  asks: 'Find out why it stopped, fix the branch or the ticket, then run it again or close it.',
  since: '2026-12-01T08:00:00.000Z',
  branches: ['quarantine/acme-7'],
  reason: 'tests failed 3 times',
  actions: [{ label: 'How to look at a held branch', guide: 'runbooks/quarantined-branch-triage.md' }],
};
const GATE: InboxItem = {
  id: 'defect-responder:DEF-1:abcd1234',
  kind: 'gate',
  ticket: 'DEF-1',
  title: 'Defect fix waits for a decision: Login page times out',
  asks: 'Approve or reject the proposed fix before the factory makes it.',
  since: '2026-12-01T09:00:00.000Z',
  gateId: 'defect-responder:DEF-1:abcd1234',
  actions: [{ label: 'Approve all and confirm', method: 'POST', route: '/gates/defect-responder:DEF-1:abcd1234/approve', token: 'GATE_APPROVE_TOKEN' }],
};

describe('WaitingPanel', () => {
  it('should say nothing is waiting when the list is empty', () => {
    expect(renderToStaticMarkup(<WaitingPanel inbox={{ items: [], notes: [] }} now={NOW} />)).toContain('Nothing is waiting on you');
  });

  it('should show the ticket with its title, the age, the reason, the branch and a Docs link for the guide', () => {
    const html = renderToStaticMarkup(<WaitingPanel inbox={{ items: [HELD], notes: [] }} now={NOW} />);

    expect([
      html.includes('<code>ACME-7</code> Stopped and kept for a person: Add greet helper'),
      html.includes('2 h ago'),
      html.includes('<div class="waiting-detail">Why: tests failed 3 times</div>'),
      html.includes('Work kept on branch <code>quarantine/acme-7</code>'),
      html.includes('<a href="#/docs">Docs screen</a> and read <code>runbooks/quarantined-branch-triage.md</code>'),
    ]).toEqual([true, true, true, true, true]);
  });

  it('should show a gate route with its readable gate id, the token by name and how to send it', () => {
    const html = renderToStaticMarkup(<WaitingPanel inbox={{ items: [GATE], notes: [] }} now={NOW} />);

    expect([
      html.includes('<code>POST /gates/defect-responder:DEF-1:abcd1234/approve</code> (needs the gate approval token (setting GATE_APPROVE_TOKEN))'),
      html.includes('Gate <code>defect-responder:DEF-1:abcd1234</code>'),
      html.includes('x-gate-approver'),
    ]).toEqual([true, true, true]);
  });

  it('should show the count in the heading and each note', () => {
    const html = renderToStaticMarkup(<WaitingPanel inbox={{ items: [HELD], notes: ['The job ledger is off.'] }} now={NOW} />);

    expect([html.includes('Waiting on you (1)'), html.includes('<p role="note">The job ledger is off.</p>')]).toEqual([true, true]);
  });

  it('should say the inbox could not be read when loading it failed', () => {
    expect(renderToStaticMarkup(<WaitingPanel inbox={undefined} now={NOW} error="gateway did not answer" />)).toContain('Could not read the inbox: gateway did not answer');
  });
});
