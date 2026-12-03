import { describe, expect, it } from 'vitest';
import { findSetting, listSettings, looksSecretByName, maskUrlCredentials, schemaKeys, suggestNames, validateValue } from './settings';
import { SETTING_META } from './settings-meta';

describe('listSettings', () => {
  it('should describe every key loadConfig reads when the metadata table is complete', () => {
    expect(Object.keys(SETTING_META).sort()).toEqual([...schemaKeys()].sort());
  });

  it('should report every setting when read from the current schema', () => {
    expect(listSettings()).toHaveLength(129);
  });

  it('should mark WEBHOOK_SECRET required and secret when the schema has no default for it', () => {
    expect(findSetting('WEBHOOK_SECRET')).toMatchObject({ required: true, secret: true, group: 'webhook' });
  });

  it('should read the default from the schema when a setting has one', () => {
    expect(findSetting('PORT')).toMatchObject({ default: '3000', type: 'integer', required: false });
  });

  it('should list the allowed values when the setting is an enum', () => {
    expect(findSetting('VCS_PROVIDER')?.allowed).toEqual(['none', 'github', 'azure_devops']);
  });

  it('should leave the default out when the setting is a secret', () => {
    expect(findSetting('SOURCE_SECRETS')?.default).toBeUndefined();
  });

  it('should note the condition when a setting is required only with another one', () => {
    expect(findSetting('AGENT_RUNNER_SCRIPT_DIR')?.requiredWhen).toBe('AGENT_RUNNER=scripted');
  });
});

describe('looksSecretByName', () => {
  it('should flag a name when it ends in _TOKEN', () => {
    expect(looksSecretByName('SOMETHING_TOKEN')).toBe(true);
  });

  it('should not flag a name when it only mentions a token in the middle', () => {
    expect(looksSecretByName('TOKEN_LIMIT')).toBe(false);
  });
});

describe('validateValue', () => {
  it('should return the schema message when the value is the wrong type', () => {
    expect(validateValue('PORT', 'abc')).toBe('Invalid input: expected number, received NaN');
  });

  it('should return undefined when the value is accepted', () => {
    expect(validateValue('PORT', '4000')).toBeUndefined();
  });
});

describe('maskUrlCredentials', () => {
  it('should hide user and password when a URL carries them', () => {
    expect(maskUrlCredentials('https://user:pw@host.example/v1')).toBe('https://***@host.example/v1');
  });
});

describe('suggestNames', () => {
  it('should offer names with the same first word when the name is unknown', () => {
    expect(suggestNames('VCS_TOKENN')).toEqual(['VCS_PROVIDER', 'VCS_TOKEN', 'VCS_ORG_URL']);
  });
});

describe('findSetting for the per-step runner settings', () => {
  it.each(['AGENT_RUNNER_IMPLEMENT', 'AGENT_RUNNER_REPAIR', 'AGENT_RUNNER_REVIEW'])('should list the five runners as the allowed values for %s', (name) => {
    expect(findSetting(name)?.allowed).toEqual(['codex', 'claude-code', 'scion', 'hermes', 'scripted']);
  });
});

describe('findSetting range', () => {
  it.each([
    ['PORT', '1 to 65535'],
    ['MAX_ATTEMPTS', '1 to 3'],
    ['REVIEW_MAX_REASKS', '0 to 2'],
    ['DECISION_REVIEW_THRESHOLD', '0 to 1'],
    ['AGENT_TIMEOUT_MS', '1 or more'],
    ['WEBHOOK_RATE_LIMIT_PER_MINUTE', '0 or more'],
  ])('should say the limits of %s as %s', (name, expected) => {
    expect(findSetting(name)?.range).toBe(expected);
  });

  it('should give no range to a setting that is not a number', () => {
    expect(findSetting('LOG_LEVEL')?.range).toBeUndefined();
  });
});
