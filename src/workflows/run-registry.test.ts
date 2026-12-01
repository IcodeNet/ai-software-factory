import { describe, expect, it } from 'vitest';
import { RunRegistry } from './run-registry';

describe('RunRegistry', () => {
  it('should answer unknown_run when no live run has that id', () => {
    expect(new RunRegistry().stop('run-1', { mode: 'drain', who: 'ann' })).toBe('unknown_run');
  });

  it('should record a drain request without aborting the force signal', () => {
    const registry = new RunRegistry();
    const handle = registry.register('run-1');

    const answer = registry.stop('run-1', { mode: 'drain', who: 'ann' });

    expect(answer).toBe('stopping');
    expect(handle.requested()).toEqual({ mode: 'drain', who: 'ann' });
    expect(handle.forceSignal.aborted).toBe(false);
  });

  it('should abort the force signal when the first request is force', () => {
    const registry = new RunRegistry();
    const handle = registry.register('run-1');

    registry.stop('run-1', { mode: 'force', who: 'ann' });

    expect(handle.forceSignal.aborted).toBe(true);
  });

  it('should upgrade a drain to force and keep the first person when a force follows', () => {
    const registry = new RunRegistry();
    const handle = registry.register('run-1');
    registry.stop('run-1', { mode: 'drain', who: 'ann' });

    const answer = registry.stop('run-1', { mode: 'force', who: 'bob' });

    expect(answer).toBe('upgraded');
    expect(handle.requested()).toEqual({ mode: 'force', who: 'ann' });
    expect(handle.forceSignal.aborted).toBe(true);
  });

  it('should keep the first request when a second drain follows', () => {
    const registry = new RunRegistry();
    const handle = registry.register('run-1');
    registry.stop('run-1', { mode: 'drain', who: 'ann' });

    const answer = registry.stop('run-1', { mode: 'drain', who: 'bob' });

    expect(answer).toBe('already_requested');
    expect(handle.requested()).toEqual({ mode: 'drain', who: 'ann' });
  });

  it('should forget the run when it is released', () => {
    const registry = new RunRegistry();
    registry.register('run-1').release();

    expect(registry.stop('run-1', { mode: 'drain', who: 'ann' })).toBe('unknown_run');
  });
});

describe('RunRegistry progress', () => {
  it('should report the last beat time of each live run and forget a released run', () => {
    let now = Date.UTC(2026, 9, 29, 9, 0, 0);
    const registry = new RunRegistry(() => now);
    const handle = registry.register('ticket-to-pr:PROJ-1:ab12cd34');
    now += 30_000;
    handle.beat();
    const live = registry.lastProgress();
    handle.release();

    expect([live, registry.lastProgress()]).toEqual([[{ runId: 'ticket-to-pr:PROJ-1:ab12cd34', at: '2026-10-29T09:00:30.000Z' }], []]);
  });
});
