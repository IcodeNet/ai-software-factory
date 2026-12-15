import { describe, expect, it } from 'vitest';
import { definitionWarning, sourceLabel } from './setting-rows';

describe('sourceLabel', () => {
  it('should name the factory definition in plain words when the value comes from it', () => {
    expect(sourceLabel('definition').label).toBe('from the factory definition');
  });

  it('should say default when the value is set nowhere', () => {
    expect(sourceLabel('default').label).toBe('default');
  });
});

describe('definitionWarning', () => {
  it('should warn that .env will win when a definition value is being changed', () => {
    expect(definitionWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'definition' }, 'hold')).toBe('This value comes from the factory definition (factory.json). Saving writes it to the settings file (.env), and that line then wins over factory.json until you remove it.');
  });

  it('should not warn when the draft still holds the definition value', () => {
    expect(definitionWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'definition' }, 'note')).toBeUndefined();
  });

  it('should not warn when the value comes from the settings file', () => {
    expect(definitionWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'file' }, 'hold')).toBeUndefined();
  });

  it('should say the definition hooks are still added when HOOKS_ENABLED is changed', () => {
    expect(definitionWarning({ key: 'HOOKS_ENABLED', value: 'protected-paths', source: 'definition' }, 'other-hook')).toBe('Saving writes this list to the settings file (.env). The hooks the factory definition (factory.json) turns on are still added to it.');
  });
});
