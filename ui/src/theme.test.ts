import { chooseTheme, otherTheme } from './theme';
import { describe, expect, it } from 'vitest';

describe('chooseTheme', () => {
  it.each([
    ['dark', true, 'dark'],
    ['light', false, 'light'],
  ] as const)('should use the stored choice %s whatever the system prefers (%s)', (stored, prefersLight, expected) => {
    expect(chooseTheme(stored, prefersLight)).toBe(expected);
  });

  it('should follow the system when nothing is stored and the system prefers light', () => {
    expect(chooseTheme(null, true)).toBe('light');
  });

  it('should be dark when nothing is stored and the system has no preference', () => {
    expect(chooseTheme(null, false)).toBe('dark');
  });

  it.each([['blue'], [''], ['DARK']])('should ignore the stored value %j because it is not a theme', (stored) => {
    expect(chooseTheme(stored, false)).toBe('dark');
  });
});

describe('otherTheme', () => {
  it('should flip dark to light and light to dark', () => {
    expect([otherTheme('dark'), otherTheme('light')]).toEqual(['light', 'dark']);
  });
});
