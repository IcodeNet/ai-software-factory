import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { JobTrail } from './jobs';
import { TicketTrail } from './ticket-trail';

const HEALED: JobTrail = {
  steps: [
    { step: 'triage', state: 'passed', attempt: 1, maxAttempts: 1 },
    {
      step: 'verify',
      state: 'passed',
      attempt: 2,
      maxAttempts: 3,
      reviews: [
        { attempt: 1, provider: 'agent:reviewer+agent:verifier', approved: false, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: false, findings: 2 }] },
        { attempt: 2, provider: 'agent:reviewer+agent:verifier', approved: true, verdicts: [{ reviewer: 'reviewer', approved: true, findings: 0 }, { reviewer: 'verifier', approved: true, findings: 0 }] },
      ],
    },
  ],
};

const HELD: JobTrail = { steps: [{ step: 'verify', state: 'failed', attempt: 3, maxAttempts: 3 }], fault: { code: 'VERIFY_FAILING', action: 'Read the check output, fix the cause, then resume.' } };

describe('TicketTrail', () => {
  it('should light every panel tile from the latest try and list both tries on the scorecard when a panel approved on the second try', () => {
    const html = renderToStaticMarkup(<TicketTrail trail={HEALED} />);

    expect(html.match(/review-tile-approved/g)?.length).toBe(2);
    expect(html).not.toContain('review-tile-rejected');
    expect(html).toContain('Try 1: rejected by verifier (2 findings)');
    expect(html).toContain('Try 2: approved by reviewer, verifier');
    expect(html).toContain('Try 2 of 3 (verify)');
  });

  it('should show a red chip and the fault code with what to do when the run was held', () => {
    const html = renderToStaticMarkup(<TicketTrail trail={HELD} />);

    expect(html).toContain('job-step job-step-failed');
    expect(html).toContain('VERIFY_FAILING');
    expect(html).toContain('Read the check output, fix the cause, then resume.');
  });

  it('should show no panel tiles when a score-based gate reviewed', () => {
    const html = renderToStaticMarkup(<TicketTrail trail={{ steps: [{ step: 'verify', state: 'passed', attempt: 1, maxAttempts: 3, reviews: [{ attempt: 1, provider: 'keyword', approved: true }] }] }} />);

    expect([html.includes('review-panel'), html.includes('Try 1: approved by the keyword gate')]).toEqual([false, true]);
  });
});
