import { describe, expect, it } from 'vitest';
import type { RunEvent } from './graph';
import { captionFor, clampPosition, describeEvent, elapsedText, eventsUpTo, orderedEvents } from './replay';

const event = (seq: number, type: RunEvent['type'], extra: Partial<RunEvent> = {}): RunEvent => ({ seq, id: `e${seq}`, type, runId: 'r1', workflow: 'ticket-to-pr', timestamp: `2026-10-25T09:00:0${seq}.500Z`, payload: {}, ...extra });
const RUN: RunEvent[] = [event(1, 'run.started'), event(2, 'step.started', { step: 'verify' }), event(3, 'step.failed', { step: 'verify' }), event(4, 'run.finished', { outcome: 'failed' })];

describe('orderedEvents', () => {
  it('should keep only the events of the run and sort them by sequence', () => {
    expect(orderedEvents([event(3, 'step.failed', { step: 'v' }), event(1, 'run.started'), { ...event(2, 'step.started'), runId: 'other' }], 'r1').map((each) => each.seq)).toEqual([1, 3]);
  });

  it('should give nothing when the run has no events', () => {
    expect(orderedEvents([], 'r1')).toEqual([]);
  });
});

describe('clampPosition', () => {
  it.each([
    [2, 4, 2],
    [-3, 4, 0],
    [9, 4, 4],
    [1.9, 4, 1],
    [Number.NaN, 4, 4],
    [Number.POSITIVE_INFINITY, 4, 4],
    [0, 0, 0],
  ])('should turn position %s of %s into %s', (position, total, expected) => {
    expect(clampPosition(position, total)).toBe(expected);
  });
});

describe('eventsUpTo', () => {
  it('should give no events at position 0', () => {
    expect(eventsUpTo(RUN, 0)).toEqual([]);
  });

  it('should give the first two events at position 2', () => {
    expect(eventsUpTo(RUN, 2).map((each) => each.seq)).toEqual([1, 2]);
  });

  it('should give all events when the position is past the end', () => {
    expect(eventsUpTo(RUN, 99)).toHaveLength(4);
  });
});

describe('describeEvent', () => {
  it.each([
    [RUN[0], 'The run started'],
    [RUN[1], 'Step verify started'],
    [RUN[2], 'Step verify failed'],
    [RUN[3], 'The run ended: failed'],
    [event(5, 'gate.waiting', { step: 'review' }), 'Step review is waiting for a person'],
    [event(6, 'step.finished'), 'Step ? finished'],
  ])('should describe %# in plain words', (each, expected) => {
    expect(describeEvent(each as RunEvent)).toBe(expected);
  });
});

describe('elapsedText', () => {
  it('should show seconds since the first event', () => {
    expect(elapsedText(RUN[0], RUN[2])).toBe('+2.0 s');
  });

  it('should show zero when the clock went backwards', () => {
    expect(elapsedText(RUN[2], RUN[0])).toBe('+0.0 s');
  });

  it.each([[undefined, RUN[0]], [RUN[0], undefined], [{ ...RUN[0], timestamp: 'nonsense' } as RunEvent, RUN[1]]])('should show zero when a time is missing or unreadable (%#)', (first, current) => {
    expect(elapsedText(first, current)).toBe('+0.0 s');
  });
});

describe('captionFor', () => {
  it('should say there is nothing to replay when the run has no events', () => {
    expect(captionFor([], 0)).toBe('No events to replay.');
  });

  it('should say the run has not started at position 0', () => {
    expect(captionFor(RUN, 0)).toBe('Before the run started.');
  });

  it('should name the position, the time and the event in the middle of a run', () => {
    expect(captionFor(RUN, 3)).toBe('3 of 4 · +2.0 s · Step verify failed');
  });

  it('should show the last event when the position is past the end', () => {
    expect(captionFor(RUN, 50)).toBe('4 of 4 · +3.0 s · The run ended: failed');
  });
});
