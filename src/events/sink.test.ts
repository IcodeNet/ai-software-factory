import { describe, expect, it, vi } from 'vitest';
import { makeMockRunEventInput } from './__mocks__/makeMockRunEventInput.mock';
import { fanOutSink, noopEventSink } from './sink';

describe('fanOutSink', () => {
  it('should pass the event to every sink when emit is called', () => {
    const first = { emit: vi.fn() };
    const second = { emit: vi.fn() };

    fanOutSink(first, second).emit(makeMockRunEventInput());

    expect(first.emit).toHaveBeenCalledWith(makeMockRunEventInput());
    expect(second.emit).toHaveBeenCalledWith(makeMockRunEventInput());
  });

  it('should still reach later sinks when an earlier sink throws', () => {
    const broken = {
      emit: () => {
        throw new Error('disk full');
      },
    };
    const healthy = { emit: vi.fn() };

    fanOutSink(broken, healthy).emit(makeMockRunEventInput());

    expect(healthy.emit).toHaveBeenCalledOnce();
  });
});

describe('noopEventSink', () => {
  it('should accept an event without doing anything when the stream is off', () => {
    expect(noopEventSink.emit(makeMockRunEventInput())).toBeUndefined();
  });
});
