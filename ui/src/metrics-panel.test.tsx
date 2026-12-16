import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MetricsView } from './metrics';
import { MetricsPanel } from './metrics-panel';

const FULL: MetricsView = {
  window: { days: 30 },
  autonomy: { finished: 8, handsOff: 5, rate: 0.625 },
  interventions: { gateDecisions: 2, steers: 1, resumes: 1, resends: 0, quarantines: 3 },
  cycleTime: { medianMinutes: 42, steps: [{ workflow: 'ticket-to-pr', step: 'verify', medianMinutes: 6, p90Minutes: 12, runs: 8 }] },
  partialBecause: [],
  cost: { currency: 'USD', medianPerDeliveredChange: 0.42, mostExpensive: [{ runId: 'ticket-to-pr:ACME-1:a1', ticket: 'ACME-1', title: 'Add greet helper', amount: 1.2, link: 'https://example.test/acme/widgets/pull/7' }] },
  reasons: {},
  scorers: [],
};

describe('MetricsPanel', () => {
  it('should show each figure with its plain label and unit when every source answered', () => {
    const html = renderToStaticMarkup(<MetricsPanel metrics={FULL} />);

    expect(html).toContain('63%');
    expect(html).toContain('5 of 8 finished tickets');
    expect(html).toContain('Times work needed a person');
    expect(html).toContain('2 decisions at a gate, 1 steering note, 1 resume, 0 tickets sent again and 3 runs stopped for a person');
    expect(html).not.toContain('partial');
    expect(html).toContain('0.42 USD');
    expect(html).toContain('Verify (tests, build, review and repairs)');
    expect(html).toContain('<code>ACME-1</code> Add greet helper');
  });

  it('should list each run check with its plain label and pass rate when scorers graded runs', () => {
    const html = renderToStaticMarkup(<MetricsPanel metrics={{ ...FULL, scorers: [{ id: 'verify-first-try', graded: 4, passed: 3, passRate: 0.75 }] }} />);

    expect(html).toContain('<strong>75%</strong> Checks passed on the first try: 3 of 4 runs passed (<code>verify-first-try</code>)');
  });

  it('should leave out the run checks when no scorer graded a run', () => {
    expect(renderToStaticMarkup(<MetricsPanel metrics={FULL} />)).not.toContain('Run checks');
  });

  it('should say the figures are partial and why when a source covers fewer days, even though figures are shown', () => {
    const html = renderToStaticMarkup(<MetricsPanel metrics={{ ...FULL, partialBecause: ['run events are kept 14 days', 'only the newest 100,000 run events were read'] }} />);

    expect([html.includes('These figures are partial: run events are kept 14 days; only the newest 100,000 run events were read.'), html.includes('63%')]).toEqual([true, true]);
  });

  it('should name the workflow and fall back to the step id when a step has no label', () => {
    const steps = [{ workflow: 'defect-responder', step: 'diagnose', medianMinutes: 3, p90Minutes: 5, runs: 2 }, { workflow: 'nightly', step: 'sweep', medianMinutes: 1, p90Minutes: 1, runs: 1 }];

    const html = renderToStaticMarkup(<MetricsPanel metrics={{ ...FULL, cycleTime: { medianMinutes: 42, steps } }} />);

    expect([html.includes('<td>Defect</td><th scope="row">Diagnose (work out the likely cause)</th>'), html.includes('<td>Workflow &quot;nightly&quot;</td><th scope="row">Step &quot;sweep&quot;</th>')]).toEqual([true, true]);
  });

  it('should say why a figure is not known when its source is off', () => {
    const html = renderToStaticMarkup(<MetricsPanel metrics={{ ...FULL, cost: null, reasons: { cost: 'cost tracking is off (COST_PRICING_PATH)' } }} />);

    expect(html).toContain('Not known: cost tracking is off (COST_PRICING_PATH).');
  });

  it('should not link a result that is not a web address', () => {
    const run = { runId: 'ticket-to-pr:ACME-1:a1', ticket: 'ACME-1', title: null, amount: 1, link: 'javascript:alert(1)' };

    const html = renderToStaticMarkup(<MetricsPanel metrics={{ ...FULL, cost: { currency: 'USD', medianPerDeliveredChange: null, mostExpensive: [run] } }} />);

    expect([html.includes('<a '), html.includes('(title no longer kept)')]).toEqual([false, true]);
  });
});
