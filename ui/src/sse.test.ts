import { describe, expect, it } from 'vitest';
import { backoffMs, SseParser } from './sse';

describe('SseParser', () => {
  it('should emit one frame when a complete event arrives in one chunk', () => {
    const parser = new SseParser();
    expect(parser.push('id: 7\nevent: step.started\ndata: {"a":1}\n\n')).toEqual([{ id: '7', event: 'step.started', data: '{"a":1}' }]);
  });

  it('should hold the frame when the chunk ends mid-line', () => {
    const parser = new SseParser();
    expect(parser.push('id: 7\ndata: {"a"')).toEqual([]);
    expect(parser.push(':1}\n\n')).toEqual([{ id: '7', data: '{"a":1}' }]);
  });

  it('should join data lines with a newline when an event has several', () => {
    const parser = new SseParser();
    expect(parser.push('data: one\ndata: two\n\n')).toEqual([{ data: 'one\ntwo' }]);
  });

  it('should ignore comment lines when they appear between events', () => {
    const parser = new SseParser();
    expect(parser.push(': keep-alive\n\ndata: x\n\n')).toEqual([{ data: 'x' }]);
  });

  it('should keep the last id when a later frame has none', () => {
    const parser = new SseParser();
    parser.push('id: 3\ndata: a\n\n');
    expect(parser.push('data: b\n\n')).toEqual([{ id: '3', data: 'b' }]);
  });
});

describe('backoffMs', () => {
  it('should return 1000 when it is the first attempt', () => {
    expect(backoffMs(0)).toBe(1000);
  });

  it('should cap at 30000 when attempts keep failing', () => {
    expect(backoffMs(9)).toBe(30000);
  });
});
