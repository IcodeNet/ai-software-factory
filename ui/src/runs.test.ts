import { describe, expect, it } from 'vitest';
import { runsFromResponse } from './runs';

const RUN = { runId: 'ticket-to-pr:MON-1:c36db999', workflow: 'ticket-to-pr', status: 'failed', startedAt: '2026-10-24T12:42:23.751Z', lastEventAt: '2026-10-24T12:42:24.488Z', eventCount: 14 };

describe('runsFromResponse', () => {
  it('should return the runs when the gateway answers with a runs list, as it really does', () => {
    expect(runsFromResponse({ runs: [RUN] })).toEqual([RUN]);
  });

  it('should return an empty list when the gateway has no runs', () => {
    expect(runsFromResponse({ runs: [] })).toEqual([]);
  });

  it.each([[null], [undefined], ['text'], [42], [[RUN]], [{}], [{ runs: 'no' }], [{ runs: null }]])('should return an empty list and not throw when the body is %j', (body) => {
    expect(runsFromResponse(body)).toEqual([]);
  });

  it('should drop an entry that is missing a field and keep the good ones', () => {
    expect(runsFromResponse({ runs: [RUN, { runId: 'x' }, null] })).toEqual([RUN]);
  });
});
