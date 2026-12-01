import { describe, expect, it } from 'vitest';
import { secretsMatch } from './secret-compare';

describe('secretsMatch', () => {
  it('should match when the secrets are equal', () => {
    expect(secretsMatch('a-shared-value-0123', 'a-shared-value-0123')).toBe(true);
  });

  it('should not match when the lengths differ', () => {
    expect(secretsMatch('short', 'a-shared-value-0123')).toBe(false);
  });

  it('should not match when only the last character differs', () => {
    expect(secretsMatch('a-shared-value-0124', 'a-shared-value-0123')).toBe(false);
  });

  it('should not match when the presented value is empty', () => {
    expect(secretsMatch('', 'a-shared-value-0123')).toBe(false);
  });
});
