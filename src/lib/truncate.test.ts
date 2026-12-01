import { describe, expect, it } from 'vitest';
import { headTail, omittedMarker } from './truncate';

const LONG_LOG = `FIRST LINE\n${'x'.repeat(1000)}\nLAST LINE: error TS2304`;

describe('headTail', () => {
  it('should return the text unchanged when it fits the budget', () => {
    expect(headTail('short output', 100)).toBe('short output');
  });

  it('should keep both the first and the last line when the text is over budget', () => {
    expect(headTail(LONG_LOG, 46)).toBe('FIRST LINE\nxxxxxxxxxxxx\n[... 989 bytes omitted ...]\nLAST LINE: error TS2304');
  });

  it('should count omitted bytes, not characters, when the text has multi-byte characters', () => {
    expect(headTail('ééééé', 4)).toBe('é\n[... 6 bytes omitted ...]\né');
  });

  it('should never split a multi-byte character when the cut lands inside one', () => {
    expect(headTail('aééb', 5)).toBe('a\n[... 2 bytes omitted ...]\néb');
  });
});

describe('omittedMarker', () => {
  it('should name the number of bytes when called', () => {
    expect(omittedMarker(42)).toBe('[... 42 bytes omitted ...]');
  });
});
