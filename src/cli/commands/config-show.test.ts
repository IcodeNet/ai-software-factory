import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../__mocks__/makeMockDefinitionFile.mock';
import { makeMockOddFolder } from '../__mocks__/makeMockOddFolder.mock';
import { formatText } from '../format';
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

  it('should note the unknown hook and say to unset it when the shell sets HOOKS_ENABLED to a name the factory does not know', () => {
    const context = makeMockCliContext({ env: { HOOKS_ENABLED: 'other' } });

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the shell) lists a hook the factory does not know: other. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'unset HOOKS_ENABLED   # in this shell; lets the settings file (.env) or the factory definition decide' }]);
  });

  it('should say to export only the known hooks when the shell lists a known and an unknown hook', () => {
    const context = makeMockCliContext({ env: { HOOKS_ENABLED: 'protected-paths, other' } });

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the shell) lists a hook the factory does not know: other. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'export HOOKS_ENABLED=protected-paths   # in this shell; keeps only the known hooks' }]);
  });

  it('should say to set only the known hooks when the settings file lists a known and an unknown hook', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'HOOKS_ENABLED=other-hook,protected-paths,acme-check\n');

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the settings file, .env) lists hooks the factory does not know: other-hook, acme-check. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'npm run factory -- config set HOOKS_ENABLED=protected-paths' }]);
  });

  it('should say to remove the line when the settings file lists only unknown hooks', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'HOOKS_ENABLED=other-hook\n');

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the settings file, .env) lists a hook the factory does not know: other-hook. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'npm run factory -- config unset HOOKS_ENABLED' }]);
  });

  it('should name the settings file in the Fix line when --file chose a file other than the default', () => {
    const context = makeMockCliContext();
    const envFile = path.join(context.cwd, 'acme widgets.env');
    fs.writeFileSync(envFile, 'HOOKS_ENABLED=other-hook\n');

    expect(configShow({ ...context, envFile }).notes?.[0]?.fix).toBe(`npm run factory -- config unset HOOKS_ENABLED --file '${envFile}'`);
  });

  it('should note the unknown hook from the shell when the definition adds its hooks to the shell\'s HOOKS_ENABLED', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', HOOKS_ENABLED: 'other' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","limits":{"protectedPaths":["infra/**"]}}');

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the shell, together with the factory definition\'s hooks) lists a hook the factory does not know: other. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'unset HOOKS_ENABLED   # in this shell; lets the settings file (.env) or the factory definition decide' }]);
  });

  it('should say to remove the file line when the definition already adds the only known hook to an unknown one in the settings file', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","limits":{"protectedPaths":["infra/**"]}}');
    fs.writeFileSync(context.envFile, 'HOOKS_ENABLED=other-hook\n');

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the settings file, .env, together with the factory definition\'s hooks) lists a hook the factory does not know: other-hook. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'npm run factory -- config unset HOOKS_ENABLED' }]);
  });

  it('should add the unknown and known hooks to the HOOKS_ENABLED row when it lists an unknown hook', () => {
    const context = makeMockCliContext({ env: { HOOKS_ENABLED: 'other' } });

    expect(configShow(context).data.settings.find((setting) => setting.name === 'HOOKS_ENABLED')).toEqual({ name: 'HOOKS_ENABLED', group: 'personas', required: false, secret: false, value: 'other', source: 'shell', unknown: ['other'], allowed: ['protected-paths'] });
  });

  it('should print the unknown hook as a NOTE line with its Fix line when HOOKS_ENABLED lists one', () => {
    const text = formatText(configShow(makeMockCliContext({ env: { HOOKS_ENABLED: 'other' } })));

    expect(text.split('\n').slice(-2)).toEqual(['NOTE HOOKS_ENABLED (set in the shell) lists a hook the factory does not know: other. The known hooks are: protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', '  Fix: unset HOOKS_ENABLED   # in this shell; lets the settings file (.env) or the factory definition decide']);
  });

  it('should quote the settings file in the ls Fix when it cannot be read and its path holds a space, a quote and $', () => {
    const context = makeMockCliContext();
    const envFile = makeMockOddFolder(context.cwd);

    expect(configShow({ ...context, envFile }).problems).toEqual([{ message: `cannot read ${context.cwd}/acme widgets o'brien $HOME (EISDIR)`, fix: `ls -l '${context.cwd}/acme widgets o'\\''brien $HOME'` }]);
  });

  it('should offer the lower-case hook in an export Fix when the shell sets HOOKS_ENABLED to a known hook in capitals', () => {
    const context = makeMockCliContext({ env: { HOOKS_ENABLED: 'PROTECTED-PATHS' } });

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the shell) lists a hook the factory does not know: PROTECTED-PATHS. The known hooks are: protected-paths. Hook names must match in case, so PROTECTED-PATHS is written protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'export HOOKS_ENABLED=protected-paths   # in this shell; keeps only the known hooks, in the right case' }]);
  });

  it('should list both names as unknown and keep only the lower-case hook when the shell mixes a capitalised hook and an unknown one', () => {
    const context = makeMockCliContext({ env: { HOOKS_ENABLED: 'Protected-Paths, other' } });

    expect(configShow(context).notes).toEqual([{ key: 'HOOKS_ENABLED', message: 'HOOKS_ENABLED (set in the shell) lists hooks the factory does not know: Protected-Paths, other. The known hooks are: protected-paths. Hook names must match in case, so Protected-Paths is written protected-paths. The gateway refuses to start until it is fixed, and npm run factory -- config check fails', fix: 'export HOOKS_ENABLED=protected-paths   # in this shell; keeps only the known hooks, in the right case' }]);
  });

  it('should offer config set with the lower-case hook when the settings file sets HOOKS_ENABLED to a known hook in capitals', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'HOOKS_ENABLED=PROTECTED-PATHS\n');

    expect(configShow(context).notes?.[0]?.fix).toBe('npm run factory -- config set HOOKS_ENABLED=protected-paths');
  });

  it('should quote the --file path in the config set Fix when a capitalised hook sits in a settings file whose path holds a space, a quote and $', () => {
    const context = makeMockCliContext();
    const envFile = `${makeMockOddFolder(context.cwd)}/.env`;
    fs.writeFileSync(envFile, 'HOOKS_ENABLED=PROTECTED-PATHS\n');

    expect(configShow({ ...context, envFile }).notes?.[0]?.fix).toBe(`npm run factory -- config set HOOKS_ENABLED=protected-paths --file '${context.cwd}/acme widgets o'\\''brien $HOME/.env'`);
  });

  it('should quote the --file path in the config unset Fix when the settings file path holds a space, a quote and $', () => {
    const context = makeMockCliContext();
    const envFile = `${makeMockOddFolder(context.cwd)}/.env`;
    fs.writeFileSync(envFile, 'HOOKS_ENABLED=other-hook\n');

    expect(configShow({ ...context, envFile }).notes?.[0]?.fix).toBe(`npm run factory -- config unset HOOKS_ENABLED --file '${context.cwd}/acme widgets o'\\''brien $HOME/.env'`);
  });

  it('should add no note and no extra row fields when HOOKS_ENABLED lists only known hooks', () => {
    const result = configShow(makeMockCliContext({ env: { HOOKS_ENABLED: 'protected-paths' } }));

    expect(result.notes).toEqual([]);
    expect(result.data.settings.find((setting) => setting.name === 'HOOKS_ENABLED')).toEqual({ name: 'HOOKS_ENABLED', group: 'personas', required: false, secret: false, value: 'protected-paths', source: 'shell' });
  });
});
