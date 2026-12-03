import { describe, expect, it } from 'vitest';
import { exampleFor, gatewaySecretFix, secretFix, setFix } from './fixes';
import { listSettings, validateValue } from './settings';

describe('setFix', () => {
  it('should leave a plain value unquoted when it has no space or shell character', () => {
    expect(setFix('PERSONAS_DIR', './personas')).toBe('npm run factory -- config set PERSONAS_DIR=./personas');
  });

  it('should quote the whole pair when the value has a space', () => {
    expect(setFix('PREPARE_COMMANDS', 'npm ci')).toBe("npm run factory -- config set 'PREPARE_COMMANDS=npm ci'");
  });

  it('should quote the pair when the value has a semicolon', () => {
    expect(setFix('VERIFY_COMMANDS', 'npm test;npm run build')).toBe("npm run factory -- config set 'VERIFY_COMMANDS=npm test;npm run build'");
  });

  it('should escape a single quote when the value has one', () => {
    expect(setFix('X', "it's")).toBe("npm run factory -- config set 'X=it'\\''s'");
  });

  it('should leave a placeholder unquoted when the example is a hint to replace', () => {
    expect(setFix('PORT', '<whole number>')).toBe('npm run factory -- config set PORT=<whole number>');
  });
});

describe('secretFix for a secret the gateway and another program must share', () => {
  it('should keep the value in an owner-only file and read it back so every shell gets the same value when the secret is EVENTS_READ_TOKEN', () => {
    expect(secretFix('EVENTS_READ_TOKEN')).toBe('mkdir -p ~/.config/ai-software-factory && { [ -s ~/.config/ai-software-factory/events_read_token ] || (umask 077 && openssl rand -hex 32 > ~/.config/ai-software-factory/events_read_token); } && export EVENTS_READ_TOKEN="$(cat ~/.config/ai-software-factory/events_read_token)"   # paste this same line in the shell that starts the gateway and in the shell that starts the ui; restart both');
  });

  it('should not put a secret value in the line when the secret is EVENTS_READ_TOKEN', () => {
    expect(secretFix('EVENTS_READ_TOKEN')).not.toMatch(/[0-9a-f]{32}/);
  });

  it('should keep the plain this-session line when the secret is not shared', () => {
    expect(secretFix('WEBHOOK_SECRET')).toBe('export WEBHOOK_SECRET="$(openssl rand -hex 32)"   # this shell session only; keep it in your secret store');
  });
});

describe('exampleFor with a setting name', () => {
  it('should give a real branch name and not a hint when the setting is BASE_BRANCH', () => {
    expect(exampleFor('string', undefined, 'BASE_BRANCH')).toBe('main');
  });

  it('should give a real number and not a hint when the setting has no named example', () => {
    expect(exampleFor('integer', undefined, 'PORT')).toBe('1');
  });
});

describe('exampleFor against the real schema', () => {
  it('should give a value the schema accepts for every setting that is not a secret', () => {
    const rejected = listSettings()
      .filter((setting) => !setting.secret)
      .filter((setting) => validateValue(setting.name, exampleFor(setting.type, setting.allowed, setting.name)) !== undefined)
      .map((setting) => setting.name);

    expect(rejected).toEqual([]);
  });
});

describe('gatewaySecretFix', () => {
  it('should give the make-once line with a note aimed at the gateway shell and the ui\'s own value when the gateway lacks the secret', () => {
    expect(gatewaySecretFix('EVENTS_READ_TOKEN')).toBe('mkdir -p ~/.config/ai-software-factory && { [ -s ~/.config/ai-software-factory/events_read_token ] || (umask 077 && openssl rand -hex 32 > ~/.config/ai-software-factory/events_read_token); } && export EVENTS_READ_TOKEN="$(cat ~/.config/ai-software-factory/events_read_token)"   # set EVENTS_READ_TOKEN in the shell that starts the gateway and restart it; it must be the same value the ui has, so if the ui read it from .env, export that value instead');
  });
});
