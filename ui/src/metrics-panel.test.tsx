import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MetricsView } from './metrics';
import { MetricsPanel } from './metrics-panel';

const FULL: MetricsView = {
  window: { days: 30 },
  autonomy: { finished: 8, handsOff: 5, rate: 0.625 },
  interventions: { gateDecisions: 2, resumes: 1, quarantines: 3 },
  cycleTime: { medianMinutes: 42, steps: { verify: { medianMinutes: 6, p90Minutes: 12, runs: 8 } } },
  cost: { currency: 'USD', medianPerDeliveredChange: 0.42, mostExpensive: [{ runId: 'ticket-to-pr:ACME-1:a1', ticket: 'ACME-1', title: 'Add greet helper', amount: 1.2, link: 'https://example.test/acme/widgets/pull/7' }] },
  reasons: {},
};

describe('MetricsPanel', () => {
  it('should show each figure with its plain label and unit when every source answered', () => {
    const html = renderToStaticMarkup(<MetricsPanel metrics={FULL} />);

    expect(html).toContain('63%');
    expect(html).toContain('5 of 8 finished tickets');
    expect(html).toContain('2 gate decisions, 1 resume and 3 runs stopped for a person');
    expect(html).toContain('0.42 USD');
    expect(html).toContain('Verify (tests, build, review and repairs)');
    expect(html).toContain('<code>ACME-1</code> Add greet helper');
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
