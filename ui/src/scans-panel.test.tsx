import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ScanRun } from './scans';
import { ScansPanel } from './scans-panel';

const NOW = Date.parse('2026-10-24T09:10:00.000Z');
const DONE: ScanRun = { id: 's1', dimension: 'testing', scannerId: 'command', startedAt: '2026-10-24T09:00:00.000Z', status: 'done', dryRun: true, findings: 4, ticketsCreated: 2, heldBack: 1, duplicates: 0 };
const FAILED: ScanRun = { ...DONE, id: 's2', dimension: 'security', status: 'failed', error: 'scanner command unavailable: not found' };

describe('ScansPanel', () => {
  it('should say how to run the first scan when there are no runs', () => {
    expect(renderToStaticMarkup(<ScansPanel runs={[]} now={NOW} />)).toContain('npm run factory -- scan run');
  });

  it('should show the kind, the state and a plain summary for a finished run', () => {
    const html = renderToStaticMarkup(<ScansPanel runs={[DONE]} now={NOW} />);

    expect([html.includes('testing'), html.includes('Done'), html.includes('4 finding(s), 2 ticket(s) drafted, none sent, 1 held back')]).toEqual([true, true, true]);
  });

  it('should show the error text of a failed run', () => {
    expect(renderToStaticMarkup(<ScansPanel runs={[FAILED]} now={NOW} />)).toContain('scanner command unavailable: not found');
  });

  it('should mark a failed run with the fail class and a done run with the ok class', () => {
    const html = renderToStaticMarkup(<ScansPanel runs={[DONE, FAILED]} now={NOW} />);

    expect([html.includes('class="ok">Done'), html.includes('class="fail">Failed')]).toEqual([true, true]);
  });

  it('should label the section for screen readers', () => {
    expect(renderToStaticMarkup(<ScansPanel runs={[]} now={NOW} />)).toContain('aria-labelledby="scans-heading"');
  });
});
