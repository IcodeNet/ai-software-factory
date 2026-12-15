import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { InboxItem } from './inbox';
import { WaitingPanel } from './waiting-panel';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const HELD: InboxItem = {
  kind: 'quarantined',
  ticket: 'ACME-7',
  title: 'Stopped and kept for a person: Add greet helper',
  asks: 'Find out why it stopped, fix the branch or the ticket, then run it again or close it.',
  since: '2026-12-01T08:00:00.000Z',
  branch: 'quarantine/acme-7',
  reason: 'tests failed 3 times',
  actions: [{ label: 'How to look at a held branch', guide: 'docs/runbooks/quarantined-branch-triage.md' }],
};

describe('WaitingPanel', () => {
  it('should say nothing is waiting when the list is empty', () => {
    expect(renderToStaticMarkup(<WaitingPanel inbox={{ items: [], notes: [] }} now={NOW} />)).toContain('Nothing is waiting on you');
  });

  it('should show the ticket with its title, the age, the reason, the branch and the action', () => {
    const html = renderToStaticMarkup(<WaitingPanel inbox={{ items: [HELD], notes: [] }} now={NOW} />);

    expect([html.includes('<code>ACME-7</code> Stopped and kept for a person: Add greet helper'), html.includes('2 h ago'), html.includes('Why: tests failed 3 times'), html.includes('<code>quarantine/acme-7</code>'), html.includes('docs/runbooks/quarantined-branch-triage.md')]).toEqual([true, true, true, true, true]);
  });

  it('should show the count in the heading and each note', () => {
    const html = renderToStaticMarkup(<WaitingPanel inbox={{ items: [HELD], notes: ['The job ledger is off.'] }} now={NOW} />);

    expect([html.includes('Waiting on you (1)'), html.includes('<p role="note">The job ledger is off.</p>')]).toEqual([true, true]);
  });
});
