import { describe, expect, it } from 'vitest';
import { saveWarning, settingsFileName, sourceLabel } from './setting-rows';

describe('sourceLabel', () => {
  it('should name the factory definition in plain words when the value comes from it', () => {
    expect(sourceLabel('definition').label).toBe('from the factory definition');
  });

  it('should say default when the value is set nowhere', () => {
    expect(sourceLabel('default').label).toBe('default');
  });
});

describe('saveWarning', () => {
  it('should warn that .env will win when a definition value is being changed', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'definition' }, 'hold')).toBe('This value comes from the factory definition file. Saving writes it to the settings file (.env), and that line then wins over the definition file until you remove it.');
  });

  it('should not warn when the draft still holds the definition value', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'definition' }, 'note')).toBeUndefined();
  });

  it('should not warn when the value comes from the settings file', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'file' }, 'hold')).toBeUndefined();
  });

  it('should say saving has no effect when the shell sets the value', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'shell' }, 'hold')).toBe('The shell that started the console sets this value, and the shell always wins. Saving writes the settings file (.env), but that has no effect while the shell still sets it.');
  });

  it('should say saving has no effect when the shell and the definition both add hooks', () => {
    expect(saveWarning({ key: 'HOOKS_ENABLED', value: 'other-hook,protected-paths', source: 'shell+definition' }, 'other-hook')).toBe('The shell that started the console sets this value, and the shell always wins. Saving writes the settings file (.env), but that has no effect while the shell still sets it.');
  });

  it('should say the definition hooks are pinned into .env when HOOKS_ENABLED is changed', () => {
    expect(saveWarning({ key: 'HOOKS_ENABLED', value: 'protected-paths', source: 'definition' }, 'protected-paths,other-hook')).toBe("Saving writes this whole list to the settings file (.env), so the hooks the factory definition file turns on are pinned there and stay on even if the definition file later drops them. The definition file's hooks are still added to whatever you save.");
  });

  it('should name the real settings file when FACTORY_ENV_FILE names another', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'definition' }, 'hold', 'acme.env')).toBe('This value comes from the factory definition file. Saving writes it to the settings file (acme.env), and that line then wins over the definition file until you remove it.');
  });

  it('should say saving has no effect when the shell exports the variable empty and the definition fills it', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: 'note', source: 'definition', shellSet: true }, 'hold')).toBe('The shell that started the console sets CHANGE_RISK_MODE to an empty value, and even an empty shell value hides the settings file. Saving writes the settings file (.env), but that has no effect until CHANGE_RISK_MODE is removed from the shell (unset CHANGE_RISK_MODE) and the console is started again. A gateway already started from that shell also keeps the empty value until it is restarted.');
  });

  it('should say saving has no effect when the shell exports the variable empty and nothing else sets it', () => {
    expect(saveWarning({ key: 'CHANGE_RISK_MODE', value: null, source: 'default', shellSet: true }, 'hold')).toBe('The shell that started the console sets CHANGE_RISK_MODE to an empty value, and even an empty shell value hides the settings file. Saving writes the settings file (.env), but that has no effect until CHANGE_RISK_MODE is removed from the shell (unset CHANGE_RISK_MODE) and the console is started again. A gateway already started from that shell also keeps the empty value until it is restarted.');
  });
});

describe('settingsFileName', () => {
  it('should keep only the file name when given a full path', () => {
    expect(settingsFileName('/home/acme/factory/acme.env')).toBe('acme.env');
  });

  it('should fall back to .env when no path is known', () => {
    expect(settingsFileName(undefined)).toBe('.env');
  });
});
