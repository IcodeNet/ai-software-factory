import { describe as suite, expect, it } from 'vitest';
import { describe } from './setup';

suite('describe', () => {
  it('should add the allowed numbers when the description does not say them', () => {
    expect(describe({ description: 'HTTP port.', range: '1 to 65535' })).toBe('HTTP port. (allowed: 1 to 65535)');
  });

  it('should not repeat the range when the description already says it', () => {
    expect(describe({ description: 'Verify attempts before quarantine, 1 to 3.', range: '1 to 3' })).toBe('Verify attempts before quarantine, 1 to 3.');
  });

  it('should return the description alone when the setting has no range', () => {
    expect(describe({ description: 'Run mode.' })).toBe('Run mode.');
  });
});
