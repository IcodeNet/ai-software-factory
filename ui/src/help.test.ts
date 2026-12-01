import { describe, expect, it } from 'vitest';
import { COMMANDS, filterCommands, HELP, keyAction, moveHighlight, type KeyInfo } from './help';

const press = (overrides: Partial<KeyInfo>): KeyInfo => ({ key: 'x', ctrlKey: false, metaKey: false, altKey: false, typing: false, ...overrides });

describe('keyAction', () => {
  it.each([
    ['Ctrl K', { key: 'k', ctrlKey: true }],
    ['Cmd K', { key: 'K', metaKey: true }],
    ['Ctrl K while typing', { key: 'k', ctrlKey: true, typing: true }],
  ] as const)('should open the palette for %s', (_name, keys) => {
    expect(keyAction(press(keys))).toBe('open-palette');
  });

  it('should open help for ? when not typing', () => {
    expect(keyAction(press({ key: '?' }))).toBe('open-help');
  });

  it('should not open help for ? while typing in a box', () => {
    expect(keyAction(press({ key: '?', typing: true }))).toBe('none');
  });

  it.each([[{ key: 'k' }], [{ key: 'k', ctrlKey: true, altKey: true }], [{ key: 'a', ctrlKey: true }]])('should ignore %j', (keys) => {
    expect(keyAction(press(keys))).toBe('none');
  });
});

describe('filterCommands', () => {
  it('should list every command for an empty search', () => {
    expect(filterCommands(COMMANDS, '')).toHaveLength(10);
  });

  it('should match a word in the label, ignoring case', () => {
    expect(filterCommands(COMMANDS, 'DOCTOR').map((c) => c.id)).toEqual(['go-doctor']);
  });

  it('should match a word in the hint', () => {
    expect(filterCommands(COMMANDS, 'navigate').map((c) => c.id)).toEqual(['go-setup', 'go-dashboard', 'go-doctor', 'go-monitor', 'go-pipeline', 'go-cost', 'go-docs']);
  });

  it('should need every word to match and return nothing when one does not', () => {
    expect(filterCommands(COMMANDS, 'go banana')).toEqual([]);
  });
});

describe('moveHighlight', () => {
  it.each([[0, 1, 3, 1], [2, 1, 3, 0], [0, -1, 3, 2], [1, -1, 3, 0], [0, 1, 0, 0]])('should move from %i by %i of %i rows to %i', (current, delta, count, expected) => {
    expect(moveHighlight(current, delta, count)).toBe(expected);
  });
});

describe('HELP', () => {
  it('should have help text for every screen', () => {
    expect(Object.keys(HELP)).toEqual(['setup', 'dashboard', 'doctor', 'pipeline', 'docs', 'monitor', 'cost']);
  });
});
