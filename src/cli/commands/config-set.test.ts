import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'dotenv';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../__mocks__/makeMockDefinitionFile.mock';
import { makeMockOddFolder } from '../__mocks__/makeMockOddFolder.mock';
import { configSet, configUnset } from './config-set';
import { configShow } from './config-show';
import { formatText } from '../format';

describe('configSet', () => {
  it('should quote the settings file in the ls Fix when it cannot be read and its path holds a space, a quote and $', () => {
    const context = makeMockCliContext();
    const envFile = makeMockOddFolder(context.cwd);

    expect(configSet({ ...context, envFile }, 'LOG_LEVEL=debug').problems).toEqual([{ message: `cannot read ${context.cwd}/acme widgets o'brien $HOME (EISDIR)`, fix: `ls -l '${context.cwd}/acme widgets o'\\''brien $HOME'` }]);
  });

  it('should refuse a secret key and say where to set it when asked to store one', () => {
    const context = makeMockCliContext();

    const result = configSet(context, `WEBHOOK_SECRET=${MOCK_SECRET_VALUE}`);

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.message).toBe('WEBHOOK_SECRET is a secret, so the factory never writes or shows it. Set it in your shell for the session, in your secret store, or add the line to your private .env yourself.');
    expect(fs.existsSync(context.envFile)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(MOCK_SECRET_VALUE);
  });

  it('should replace the existing line when the key is already in the file', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, '# note\nPORT=3000\nLOG_LEVEL=info\n');

    configSet(context, 'PORT=4000');

    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('# note\nPORT=4000\nLOG_LEVEL=info\n');
  });

  it('should refuse a value the schema rejects when the type is wrong', () => {
    const result = configSet(makeMockCliContext(), 'PORT=abc');

    expect(result.problems[0]).toEqual({ key: 'PORT', message: 'PORT must be a number', fix: 'npm run factory -- config set PORT=1   # all rules: npm run factory -- config schema --json' });
  });

  it('should show the saved URL without its password when the password holds an @', () => {
    const result = configSet(makeMockCliContext(), 'DECISION_URL=https://acme-user:p@ss@decide.acme-widgets.example/v1');

    expect(result.data.value).toBe('https://***@decide.acme-widgets.example/v1');
  });

  it('should keep the stored credentials when the shown masked value is sent back unchanged', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=http:acme-user:SE CRET@decisions.acme-widgets.example\n');
    const shown = configSet(context, 'DECISION_URL=http:acme-user:SE CRET@decisions.acme-widgets.example').data.value ?? '';
    const before = fs.readFileSync(context.envFile, 'utf8');

    const result = configSet(context, `DECISION_URL=${shown}`);

    expect(shown).not.toContain('SE CRET');
    expect(result.exitCode).toBe(0);
    expect(result.data.changed).toBe(false);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe(before);
    expect(before).toContain('SE CRET');
  });

  it('should keep a stored odd form when its shown value is saved back, even if that shown value is not an address', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=u:SECRET@@decisions.acme-widgets.example\n');

    const result = configSet(context, 'DECISION_URL=***@decisions.acme-widgets.example');

    expect(result.exitCode).toBe(0);
    expect(result.data.changed).toBe(false);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=u:SECRET@@decisions.acme-widgets.example\n');
  });

  it('should refuse a new value that still holds the mask over stored credentials', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@decisions.acme-widgets.example\n');

    const result = configSet(context, 'DECISION_URL=https://***@other.acme-widgets.example');

    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.message).toBe('DECISION_URL still holds ***, which marks the hidden parts of its current value (a user name and password, a query after ? or a fragment after #, or the path of an address that follows a query)');
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://acme-user:SECRET@decisions.acme-widgets.example\n');
  });

  it('should keep the stored credentials and query when the shown value is sent back unchanged', () => {
    const context = makeMockCliContext();
    const stored = "DECISION_URL='https://acme-user:SECRET@decisions.acme-widgets.example/v1?token=SECRET2#part'\n";
    fs.writeFileSync(context.envFile, stored);
    const shown = configShow(context).data.settings.find((setting) => setting.name === 'DECISION_URL')?.value ?? '';

    const result = configSet(context, `DECISION_URL=${shown}`);

    expect(shown).toBe('https://***@decisions.acme-widgets.example/v1?***#***');
    expect(result.exitCode).toBe(0);
    expect(result.data.changed).toBe(false);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe(stored);
  });

  it('should refuse a new value that still holds ?*** or #*** over a stored query or fragment', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, "DECISION_URL='https://decisions.acme-widgets.example/v1?token=SECRET#part'\n");

    const results = [configSet(context, 'DECISION_URL=https://decisions.acme-widgets.example/v2?***'), configSet(context, 'DECISION_URL=https://other.acme-widgets.example/v1#***')];

    expect(results.map((result) => [result.exitCode, result.data.refused, result.problems[0]?.key])).toEqual([
      [1, true, 'DECISION_URL'],
      [1, true, 'DECISION_URL'],
    ]);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe("DECISION_URL='https://decisions.acme-widgets.example/v1?token=SECRET#part'\n");
  });

  it('should save a value that holds ?*** when the stored value has no hidden query', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://decisions.acme-widgets.example/v1\n');

    const result = configSet(context, 'DECISION_URL=https://decisions.acme-widgets.example/v1?***');

    expect(result.data.changed).toBe(true);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://decisions.acme-widgets.example/v1?***\n');
  });

  it('should refuse a value that holds the mask when the credentials come only from the shell', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://acme-user:SECRET@decisions.acme-widgets.example/v1' } });

    const result = configSet(context, 'DECISION_URL=https://***@other.acme-widgets.example/v1');

    expect(result.exitCode).toBe(1);
    expect(result.data.refused).toBe(true);
    expect(fs.existsSync(context.envFile)).toBe(false);
  });

  it('should leave the file alone when the shell holds a shown value and that shown value is sent back', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://***@h.example' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://u:FILESECRET@h.example\n');

    const result = configSet(context, 'DECISION_URL=https://***@h.example');

    expect([result.exitCode, result.data.changed, fs.readFileSync(context.envFile, 'utf8')]).toEqual([0, false, 'DECISION_URL=https://u:FILESECRET@h.example\n']);
  });

  it('should write nothing when the shell holds a shown value for another host than the file and that shown value is sent back', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://***@shell.example' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://u:FILESECRET@file.example\n');

    const result = configSet(context, 'DECISION_URL=https://***@shell.example');

    expect([result.exitCode, result.data.changed, result.data.refused, fs.readFileSync(context.envFile, 'utf8')]).toEqual([0, false, false, 'DECISION_URL=https://u:FILESECRET@file.example\n']);
  });

  it('should refuse a changed value that holds the mask when the shell holds a shown value for another host than the file', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://***@shell.example' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://u:FILESECRET@file.example\n');

    const result = configSet(context, 'DECISION_URL=https://***@other.example');

    expect([result.exitCode, result.data.refused, fs.readFileSync(context.envFile, 'utf8')]).toEqual([1, true, 'DECISION_URL=https://u:FILESECRET@file.example\n']);
  });

  it('should write nothing when the shown shell value is sent back unchanged', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://acme-user:SECRET@decisions.acme-widgets.example/v1?token=SECRET2' } });

    const result = configSet(context, 'DECISION_URL=https://***@decisions.acme-widgets.example/v1?***');

    expect(result.exitCode).toBe(0);
    expect(result.data.changed).toBe(false);
    expect(fs.existsSync(context.envFile)).toBe(false);
  });

  it('should say the file is left as it is and the shell value is in use when the file line\'s shown value is sent back while the shell sets another', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://shell.acme-widgets.example/v1' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'DECISION_URL=https://***@file.acme-widgets.example/v1');

    expect([result.exitCode, result.data.changed, result.data.shellInUse]).toEqual([0, false, true]);
    expect(formatText(result)).toBe(`unchanged DECISION_URL=https://***@file.acme-widgets.example/v1 in ${context.envFile}; the file is left as it is, and the value set in the shell is the one in use`);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');
  });

  it('should print only unchanged when the shown value sent back is the shell value in use', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://acme-user:SECRET@decisions.acme-widgets.example/v1' } });

    const result = configSet(context, 'DECISION_URL=https://***@decisions.acme-widgets.example/v1');

    expect(formatText(result)).toBe(`unchanged DECISION_URL=https://***@decisions.acme-widgets.example/v1 in ${context.envFile}`);
  });

  it('should say the shell value stays in use until it is unset when a plain write goes to a file the shell outranks', () => {
    const context = makeMockCliContext({ env: { PORT: '3000' } });

    const result = configSet(context, 'PORT=4000');

    expect([result.exitCode, result.data.changed, result.data.shellInUse]).toEqual([0, true, true]);
    expect(formatText(result)).toBe(`set PORT=4000 in ${context.envFile}; the value set in the shell is the one in use until you run \`unset PORT\` in that shell`);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('PORT=4000\n');
  });

  it('should print only set when a plain write sends the value the shell already sets', () => {
    const context = makeMockCliContext({ env: { PORT: '4000' } });

    const result = configSet(context, 'PORT=4000');

    expect(formatText(result)).toBe(`set PORT=4000 in ${context.envFile}`);
  });

  it('should name the shell in the Fix line when a changed value keeps the file line\'s *** while the shell sets the value in use', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://shell.acme-widgets.example/v1' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'DECISION_URL=https://***@other.acme-widgets.example/v1');

    expect([result.exitCode, result.problems[0]?.fix]).toEqual([1, 'type the whole value, including the hidden parts, or leave DECISION_URL as it is; the value set in the shell is the one in use until you run `unset DECISION_URL` in that shell']);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');
  });

  it('should say the shell value stays in use until it is unset when the stored value is written again while the shell sets another', () => {
    const context = makeMockCliContext({ env: { PORT: '3000' } });
    fs.writeFileSync(context.envFile, 'PORT=4000\n');

    const result = configSet(context, 'PORT=4000');

    expect([result.data.changed, result.data.kept]).toEqual([false, undefined]);
    expect(formatText(result)).toBe(`unchanged PORT=4000 in ${context.envFile}; the value set in the shell is the one in use until you run \`unset PORT\` in that shell`);
  });

  it('should name the built-in default in the Fix line when the shell sets the key to a blank value and nothing fills it', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: '  ' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'DECISION_URL=https://***@other.acme-widgets.example/v1');

    expect(result.problems[0]?.fix).toBe('type the whole value, including the hidden parts, or leave DECISION_URL as it is; the shell sets DECISION_URL to an empty value, so the built-in default is the one in use until you run `unset DECISION_URL` in that shell');
  });

  it('should name the built-in default when a plain write goes to a file under a blank shell value that nothing fills', () => {
    const context = makeMockCliContext({ env: { PORT: '' } });

    const result = configSet(context, 'PORT=4000');

    expect([result.data.shellInUse, result.data.inUseFrom]).toEqual([true, 'default']);
    expect(formatText(result)).toBe(`set PORT=4000 in ${context.envFile}; the shell sets PORT to an empty value, so the built-in default is the one in use until you run \`unset PORT\` in that shell`);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('PORT=4000\n');
  });

  it('should name the built-in default when the factory definition is present but does not fill the key a blank shell value hides', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', PORT: '  ' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","models":{"low":{"url":"https://models.acme-widgets.example/v1"}}}');
    fs.writeFileSync(context.envFile, 'PORT=3500\n');

    const result = configSet(context, 'PORT=4000');

    expect(formatText(result)).toBe(`set PORT=4000 in ${context.envFile}; the shell sets PORT to an empty value, so the built-in default is the one in use until you run \`unset PORT\` in that shell`);
  });

  it('should say the file is left as it is and name the built-in default when the file line\'s shown value is sent back under a blank shell value', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: '' } });
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'DECISION_URL=https://***@file.acme-widgets.example/v1');

    expect([result.data.kept, result.data.inUseFrom]).toEqual([true, 'default']);
    expect(formatText(result)).toBe(`unchanged DECISION_URL=https://***@file.acme-widgets.example/v1 in ${context.envFile}; the file is left as it is, and the shell sets DECISION_URL to an empty value, so the built-in default is the one in use`);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');
  });

  it('should name the shell value together with the factory definition\'s hooks when the definition adds a hook to the shell\'s HOOKS_ENABLED', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', HOOKS_ENABLED: 'other' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","limits":{"protectedPaths":["infra/**"]}}');

    const result = configSet(context, 'HOOKS_ENABLED=protected-paths');

    expect([result.data.shellInUse, result.data.inUseFrom]).toEqual([true, 'shell+definition']);
    expect(formatText(result)).toBe(`set HOOKS_ENABLED=protected-paths in ${context.envFile}; the value set in the shell, together with the factory definition's hooks, is the one in use until you run \`unset HOOKS_ENABLED\` in that shell`);
  });

  it('should name the factory definition when a blank shell value lets it fill the key a plain write sets', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', MODEL_LOW_URL: '' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","models":{"low":{"url":"https://models.acme-widgets.example/v1"}}}');

    const result = configSet(context, 'MODEL_LOW_URL=https://models.acme-widgets.example/v3');

    expect([result.data.shellInUse, result.data.inUseFrom]).toEqual([true, 'definition']);
    expect(formatText(result)).toBe(`set MODEL_LOW_URL=https://models.acme-widgets.example/v3 in ${context.envFile}; the shell sets MODEL_LOW_URL to an empty value, so the factory definition's value is the one in use until you run \`unset MODEL_LOW_URL\` in that shell`);
  });

  it('should name the factory definition in the Fix line when a blank shell value lets it fill the key', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', MODEL_LOW_URL: '' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","models":{"low":{"url":"https://models.acme-widgets.example/v1"}}}');
    fs.writeFileSync(context.envFile, 'MODEL_LOW_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'MODEL_LOW_URL=https://***@other.acme-widgets.example/v1');

    expect(result.problems[0]?.fix).toBe("type the whole value, including the hidden parts, or leave MODEL_LOW_URL as it is; the shell sets MODEL_LOW_URL to an empty value, so the factory definition's value is the one in use until you run `unset MODEL_LOW_URL` in that shell");
  });

  it('should say the file is left as it is and name the factory definition when the file line\'s shown value is sent back under a blank shell value', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json', MODEL_LOW_URL: '' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","models":{"low":{"url":"https://models.acme-widgets.example/v1"}}}');
    fs.writeFileSync(context.envFile, 'MODEL_LOW_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'MODEL_LOW_URL=https://***@file.acme-widgets.example/v1');

    expect(formatText(result)).toBe(`unchanged MODEL_LOW_URL=https://***@file.acme-widgets.example/v1 in ${context.envFile}; the file is left as it is, and the shell sets MODEL_LOW_URL to an empty value, so the factory definition's value is the one in use`);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('MODEL_LOW_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');
  });

  it('should keep the file Fix line without the shell clause when no shell value is set', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@file.acme-widgets.example/v1\n');

    const result = configSet(context, 'DECISION_URL=https://***@other.acme-widgets.example/v1');

    expect(result.problems[0]?.fix).toBe('type the whole value, including the hidden parts, or leave DECISION_URL as it is');
  });

  it('should leave a first line that holds credentials alone when the file has two lines for the key', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://acme-user:SECRET@decisions.acme-widgets.example\nDECISION_URL=https://decisions.acme-widgets.example\n');

    const result = configSet(context, 'DECISION_URL=https://***@other.acme-widgets.example');

    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://acme-user:SECRET@decisions.acme-widgets.example\nDECISION_URL=https://***@other.acme-widgets.example\n');
  });

  it('should refuse a new value that keeps the bare *** over the rest of a cut query', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'DECISION_URL=https://d.example/v1?a=1,b=SECRET\n');

    const result = configSet(context, 'DECISION_URL=https://d.example/v1?a=2,***');

    expect([result.exitCode, result.data.refused, result.problems[0]?.message]).toEqual([1, true, 'DECISION_URL still holds ***, which marks the hidden parts of its current value (a user name and password, a query after ? or a fragment after #, or the path of an address that follows a query)']);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('DECISION_URL=https://d.example/v1?a=1,b=SECRET\n');
  });

  it('should refuse a new value that keeps the bare *** over a query that held a space', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, "DECISION_URL='http://a.example/?t=SE CRET'\n");

    const result = configSet(context, 'DECISION_URL=http://a.example/?t=x ***');

    expect(result.data.refused).toBe(true);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe("DECISION_URL='http://a.example/?t=SE CRET'\n");
  });

  it('should say to change the shell or unset the key when the hidden value is set in the shell', () => {
    const context = makeMockCliContext({ env: { DECISION_URL: 'https://decisions.acme-widgets.example/v1?token=SECRET' } });

    const result = configSet(context, 'DECISION_URL=https://decisions.acme-widgets.example/v2?***');

    expect(result.problems[0]?.fix).toBe('the value in use is set in the shell; change it there, or run `unset DECISION_URL` first and then type the whole value');
  });

  it('should say to change the definition when the hidden value comes from FACTORY_DEFINITION', () => {
    const context = makeMockCliContext({ env: { FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","models":{"low":{"url":"https://models.acme-widgets.example/v1?region=eu#part"}}}');

    const result = configSet(context, 'MODEL_LOW_URL=https://models.acme-widgets.example/v2?***');

    expect(result.problems[0]?.fix).toBe('the value in use comes from the factory definition (the FACTORY_DEFINITION file); change it there, or type the whole value, including the hidden parts');
    expect(fs.existsSync(context.envFile)).toBe(false);
  });

  it('should change the real setting and leave another key\'s quoted lines alone when one of them looks like it', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, "PORT=3000\nVERIFY_COMMANDS='echo ready\nPORT=7777\n'\n");

    configSet(context, 'PORT=4000');

    expect(parse(fs.readFileSync(context.envFile, 'utf8'))).toEqual({ PORT: '4000', VERIFY_COMMANDS: 'echo ready\nPORT=7777\n' });
  });

  it('should suggest close names when the key is unknown', () => {
    expect(configSet(makeMockCliContext(), 'VCS_PROVIDR=none').problems[0]?.message).toBe('VCS_PROVIDR is not a setting the gateway reads; did you mean VCS_PROVIDER, VCS_TOKEN, VCS_ORG_URL?');
  });
});

describe('configUnset', () => {
  it('should remove the line when the key is in the file', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=4000\nLOG_LEVEL=info\n');

    const result = configUnset(context, 'PORT');

    expect(result.data.changed).toBe(true);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('LOG_LEVEL=info\n');
  });

  it('should refuse when the key is a secret', () => {
    expect(configUnset(makeMockCliContext(), 'GATE_APPROVE_TOKEN').exitCode).toBe(1);
  });
});

describe('configSet when a Fix line hint is pasted unchanged', () => {
  it('should say the hint is not a value and write nothing', () => {
    const context = makeMockCliContext();

    const result = configSet(context, 'PORT=<whole number>');

    expect(result.problems[0]?.message).toBe('PORT: <whole number> is a hint, not a value. Replace it with a real value before you run the command.');
    expect(fs.existsSync(context.envFile)).toBe(false);
  });
});
