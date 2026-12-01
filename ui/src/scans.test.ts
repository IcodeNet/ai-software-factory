import { describe, expect, it } from 'vitest';
import { runSummary, scansFromResponse, type ScanRun } from './scans';

const RUN: ScanRun = { id: 's1', dimension: 'testing', scannerId: 'command', startedAt: '2026-10-24T09:00:00.000Z', status: 'done', dryRun: false, findings: 4, ticketsCreated: 2, heldBack: 1, duplicates: 1 };

describe('scansFromResponse', () => {
  it('should read a good answer', () => {
    expect(scansFromResponse({ enabled: true, runs: [RUN] })).toEqual({ enabled: true, runs: [RUN] });
  });

  it.each([[null], ['text'], [42], [undefined], [[]]])('should give an empty disabled view for %j', (body) => {
    expect(scansFromResponse(body)).toEqual({ enabled: false, runs: [] });
  });

  it('should drop a run with a wrong shape and keep the good one', () => {
    expect(scansFromResponse({ enabled: true, runs: [{ id: 'x' }, RUN, { ...RUN, status: 'weird' }, { ...RUN, findings: 'many' }] }).runs).toEqual([RUN]);
  });

  it('should treat a missing runs list as empty', () => {
    expect(scansFromResponse({ enabled: true })).toEqual({ enabled: true, runs: [] });
  });

  it('should only count enabled when it is exactly true', () => {
    expect(scansFromResponse({ enabled: 'yes', runs: [] }).enabled).toBe(false);
  });
});

describe('runSummary', () => {
  it('should say what was created, held back and already ticketed', () => {
    expect(runSummary(RUN)).toBe('4 finding(s), 2 ticket(s) created, 1 held back, 1 already ticketed');
  });

  it('should say tickets were drafted and none sent in a dry run', () => {
    expect(runSummary({ ...RUN, dryRun: true, heldBack: 0, duplicates: 0 })).toBe('4 finding(s), 2 ticket(s) drafted, none sent');
  });

  it('should say a failed run did not finish', () => {
    expect(runSummary({ ...RUN, status: 'failed' })).toBe('The scan did not finish.');
  });

  it('should say a running scan is in progress', () => {
    expect(runSummary({ ...RUN, status: 'running' })).toBe('Scan in progress.');
  });
});
