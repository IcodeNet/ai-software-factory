import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../__mocks__/makeMockDefinitionFile.mock';
import { configShow } from './config-show';

describe('configShow', () => {
  it('should show a secret only as set when the shell holds its value', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: MOCK_SECRET_VALUE } });

    const result = configShow(context);

    expect(result.data.settings[6]).toEqual({ name: 'WEBHOOK_SECRET', group: 'webhook', required: true, secret: true, value: 'set', source: 'shell' });
    expect(JSON.stringify(result)).not.toContain(MOCK_SECRET_VALUE);
  });

  it('should show not set when a secret is the none placeholder', () => {
    const context = makeMockCliContext({ env: { VCS_TOKEN: 'none' } });

    expect(configShow(context).data.settings[51]).toMatchObject({ name: 'VCS_TOKEN', value: 'not set' });
  });

  it('should show (default) when a plain setting has no value anywhere', () => {
    expect(configShow(makeMockCliContext()).data.settings[1]).toEqual({ name: 'PORT', group: 'server', required: false, secret: false, value: '(default)', source: 'default', default: '3000' });
  });

  it('should hide URL credentials when a plain setting holds them', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://user:pw@decide.example/v1' } });

    expect(configShow(context).data.settings[9]).toMatchObject({ name: 'DECISION_URL', value: 'https://***@decide.example/v1' });
  });

  it('should read a setting from .env when no other settings file is named', () => {
    const context = makeMockCliContext({ env: {} });
    fs.writeFileSync(path.join(context.cwd, '.env'), 'PORT=4242\n');

    expect(configShow(context).data.settings[1]).toMatchObject({ name: 'PORT', value: '4242', source: 'file' });
  });

  it('should mark a value as from the definition when FACTORY_DEFINITION fills a blank .env line', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd);
    fs.writeFileSync(context.envFile, 'CHANGE_RISK_MODE=\n');

    expect(configShow(context).data.settings.find((setting) => setting.name === 'CHANGE_RISK_MODE')).toMatchObject({ value: 'note', source: 'definition' });
  });

  it('should mark HOOKS_ENABLED as both when .env and the definition each add hooks', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","limits":{"protectedPaths":["infra/**"]}}');
    fs.writeFileSync(context.envFile, 'HOOKS_ENABLED=other-hook\n');

    expect(configShow(context).data.settings.find((setting) => setting.name === 'HOOKS_ENABLED')).toMatchObject({ value: 'other-hook,protected-paths', source: 'file+definition' });
  });

  it('should mark HOOKS_ENABLED as from the file when .env already lists every definition hook', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","limits":{"protectedPaths":["infra/**"]}}');
    fs.writeFileSync(context.envFile, 'HOOKS_ENABLED=protected-paths\n');

    expect(configShow(context).data.settings.find((setting) => setting.name === 'HOOKS_ENABLED')).toMatchObject({ value: 'protected-paths', source: 'file' });
  });
});
