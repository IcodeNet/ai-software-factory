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

  it('should hide the whole password when a URL setting holds more than one @', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://acme-user:p@ss@decide.acme-widgets.example/v1' } });

    expect(configShow(context).data.settings[9]).toMatchObject({ name: 'DECISION_URL', value: 'https://***@decide.acme-widgets.example/v1' });
  });

  it('should show a repository address in the scp form as written when it has no password', () => {
    const context = makeMockCliContext({ env: { REPO_URL: 'git@code.acme-widgets.example:acme/widgets.git' } });

    expect(configShow(context).data.settings.find((setting) => setting.name === 'REPO_URL')).toMatchObject({ value: 'git@code.acme-widgets.example:acme/widgets.git' });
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

  it('should note that the shell still decides when it exports an empty variable the definition fills', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', CHANGE_RISK_MODE: '' } });
    makeMockDefinitionFile(context.cwd);
    fs.writeFileSync(context.envFile, 'CHANGE_RISK_MODE=hold\n');

    expect(configShow(context).notes).toEqual([{ key: 'CHANGE_RISK_MODE', message: 'CHANGE_RISK_MODE is set to an empty value in the shell, so any CHANGE_RISK_MODE line in the settings file (.env) is ignored and the factory definition file fills it; npm run factory -- config set has no effect on it while the shell sets it; a gateway already started from that shell keeps the empty value until it is restarted', fix: 'unset CHANGE_RISK_MODE   # lets the settings file (.env) or the factory definition decide' }]);
  });

  it('should note that the built-in default applies when an empty shell variable hides a settings file line and no definition is set', () => {
    const context = makeMockCliContext({ env: { CHANGE_RISK_MODE: '' } });
    fs.writeFileSync(context.envFile, 'CHANGE_RISK_MODE=hold\n');

    expect(configShow(context).notes).toEqual([{ key: 'CHANGE_RISK_MODE', message: 'CHANGE_RISK_MODE is set to an empty value in the shell, so any CHANGE_RISK_MODE line in the settings file (.env) is ignored and the built-in default applies; npm run factory -- config set has no effect on it while the shell sets it; a gateway already started from that shell keeps the empty value until it is restarted', fix: 'unset CHANGE_RISK_MODE   # lets the settings file (.env) or the factory definition decide' }]);
  });

  it('should say a secret counts as not set when the shell exports it empty over a settings file line', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: '' } });
    fs.writeFileSync(context.envFile, `WEBHOOK_SECRET=${MOCK_SECRET_VALUE}\n`);

    expect(configShow(context).notes).toEqual([{ key: 'WEBHOOK_SECRET', message: 'WEBHOOK_SECRET is set to an empty value in the shell, so any WEBHOOK_SECRET line in the settings file (.env) is ignored and it counts as not set; a gateway already started from that shell keeps the empty value until it is restarted', fix: 'unset WEBHOOK_SECRET   # lets the settings file (.env) or the factory definition decide' }]);
  });

  it('should add no note when an empty shell variable hides nothing', () => {
    expect(configShow(makeMockCliContext({ env: { CHANGE_RISK_MODE: '' } })).notes).toEqual([]);
  });
});
