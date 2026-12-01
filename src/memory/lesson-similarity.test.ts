import { describe, expect, it } from 'vitest';
import { isNearDuplicate, lessonSimilarity, lessonTerms } from './lesson-similarity';

describe('lessonTerms', () => {
  it('should drop punctuation, numbers, short words and stop words when given a sentence', () => {
    expect([...lessonTerms('Create the module, then run tsc 5.0 before importing it!')]).toEqual(['create', 'module', 'run', 'tsc', 'importing']);
  });
});

describe('lessonSimilarity', () => {
  it('should score 1 when two lessons differ only in case and punctuation', () => {
    expect(lessonSimilarity('Create the module before importing it.', 'create THE module; before importing it')).toBe(1);
  });

  it('should score 0 when two lessons share no terms', () => {
    expect(lessonSimilarity('Serialise session refresh', 'Include region in cache key')).toBe(0);
  });

  it('should score 0 when both texts are empty', () => {
    expect(lessonSimilarity('', '')).toBe(0);
  });
});

describe('isNearDuplicate', () => {
  it('should match when one word was added to a long lesson', () => {
    expect(isNearDuplicate('Serialise async session refresh with a single in-flight promise', 'Serialise the async session refresh with a single in-flight promise now')).toBe(true);
  });

  it('should not match when half the terms differ', () => {
    expect(isNearDuplicate('Serialise async session refresh', 'Renew the session cookie early')).toBe(false);
  });
});
