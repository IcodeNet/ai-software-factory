import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../__mocks__/makeMockDefinitionFile.mock';
import { makeMockOddFolder } from '../__mocks__/makeMockOddFolder.mock';
import { formatText } from '../format';
import { configCheck } from './config-check';

const VALID_SECRET = 'a-valid-sixteen-plus-value';

describe('configCheck', () => {
  it('should pass when the shell supplies the one required secret', () => {
    const result = configCheck(makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } }));

    expect(result.exitCode).toBe(0);
    expect(result.problems).toEqual([]);
  });

  it('should give a session-only Fix line when the required secret is missing', () => {
    const result = configCheck(makeMockCliContext());

    expect(result.exitCode).toBe(1);
    expect(result.problems).toEqual([{ key: 'WEBHOOK_SECRET', message: 'WEBHOOK_SECRET: is required', fix: 'export WEBHOOK_SECRET="$(openssl rand -hex 32)"   # this shell session only; keep it in your secret store' }]);
  });

  it('should accept a secret line in a private settings file and never print its value', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(context.envFile, `VCS_TOKEN=${MOCK_SECRET_VALUE}\n`, { mode: 0o600 });

    const result = configCheck(context);

    expect(result.problems).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(MOCK_SECRET_VALUE);
  });

  it('should accept GATEWAY_URL in the settings file, since factory ui reads it from there', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(context.envFile, 'GATEWAY_URL=http://127.0.0.1:3000\n', { mode: 0o600 });

    expect(configCheck(context).problems).toEqual([]);
  });

  it('should say to make the file private when other users on the machine can read it', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(context.envFile, 'LOG_LEVEL=info\n', { mode: 0o644 });
    fs.chmodSync(context.envFile, 0o644);

    expect(configCheck(context).problems).toEqual([{ message: `${context.envFile} can be read by other users on this machine, and it may hold secrets`, fix: `chmod 600 '${context.envFile}'` }]);
  });

  it('should say how to move a left-over factory.env into the settings file when one sits beside it', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(path.join(context.cwd, 'factory.env'), 'SCAN_ENABLED=true\n');
    const retired = path.join(context.cwd, 'factory.env');

    expect(configCheck(context).problems).toEqual([{ message: `${retired} is no longer read: the factory uses one settings file, ${context.envFile}`, fix: `{ echo; cat '${retired}'; } >> '${context.envFile}' && chmod 600 '${context.envFile}' && rm '${retired}'   # moves its settings into the one settings file` }]);
  });

  it('should quote the settings file in the chmod Fix when its path holds a space, a quote and $', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    const envFile = `${makeMockOddFolder(context.cwd)}/.env`;
    fs.writeFileSync(envFile, 'LOG_LEVEL=info\n');
    fs.chmodSync(envFile, 0o644);

    expect(configCheck({ ...context, envFile }).problems.map((problem) => problem.fix)).toEqual([`chmod 600 '${context.cwd}/acme widgets o'\\''brien $HOME/.env'`]);
  });

  it('should quote every path in the move Fix when the folder holding factory.env has a space, a quote and $ in its name', () => {
    const base = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    const cwd = makeMockOddFolder(base.cwd);
    fs.writeFileSync(path.join(cwd, 'factory.env'), 'SCAN_ENABLED=true\n');

    expect(configCheck({ ...base, cwd, envFile: path.join(cwd, '.env') }).problems.map((problem) => problem.fix)).toEqual([`{ echo; cat '${base.cwd}/acme widgets o'\\''brien $HOME/factory.env'; } >> '${base.cwd}/acme widgets o'\\''brien $HOME/.env' && chmod 600 '${base.cwd}/acme widgets o'\\''brien $HOME/.env' && rm '${base.cwd}/acme widgets o'\\''brien $HOME/factory.env'   # moves its settings into the one settings file`]);
  });

  it('should quote the settings file in the ls Fix when it cannot be read and its path holds a space, a quote and $', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    const envFile = makeMockOddFolder(context.cwd);

    expect(configCheck({ ...context, envFile }).problems[0]).toEqual({ message: `cannot read ${context.cwd}/acme widgets o'brien $HOME (EISDIR)`, fix: `ls -l '${context.cwd}/acme widgets o'\\''brien $HOME'` });
  });

  it('should point at config set when a file value is invalid', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(context.envFile, 'VCS_PROVIDER=carrier-pigeon\n', { mode: 0o600 });

    expect(configCheck(context).problems[0]?.fix).toBe('npm run factory -- config set VCS_PROVIDER=none');
  });
});

describe('configCheck Fix line for a rule that names two settings', () => {
  it('should point at the missing setting and not at the one that caused the rule when AGENT_RUNNER is scripted without a script folder', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: 'a'.repeat(40), AGENT_RUNNER: 'scripted' } });

    const result = configCheck(context);

    expect(result.problems).toEqual([{ key: 'AGENT_RUNNER_SCRIPT_DIR', message: 'AGENT_RUNNER_SCRIPT_DIR is required when AGENT_RUNNER=scripted', fix: 'npm run factory -- config set AGENT_RUNNER_SCRIPT_DIR=./path/to/folder' }]);
  });
});

describe('configCheck half-set scans', () => {
  it('should accept scans switched on alone, since the agent scanner is the default', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: 'a'.repeat(40) } });
    fs.writeFileSync(context.envFile, 'SCAN_ENABLED=true\n', { mode: 0o600 });

    expect(configCheck(context).problems).toEqual([]);
  });

  it('should name the missing command and say the gateway still starts when the command scanner has no command', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: 'a'.repeat(40) } });
    fs.writeFileSync(context.envFile, 'SCAN_ENABLED=true\nSCAN_ADAPTERS=command\n', { mode: 0o600 });

    const result = configCheck(context);

    expect(result.problems.map((problem) => problem.message)).toEqual(['SCAN_COMMAND is required when SCAN_ADAPTERS includes command. The gateway starts with scans off until this is fixed']);
  });
});

describe('configCheck with FACTORY_DEFINITION', () => {
  it('should note each key the settings file sets over the definition without failing', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET, FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd);
    fs.writeFileSync(context.envFile, 'CHANGE_RISK_MODE=hold\n', { mode: 0o600 });

    const result = configCheck(context);

    expect({ exitCode: result.exitCode, problems: result.problems, notes: result.notes }).toEqual({
      exitCode: 0,
      problems: [],
      notes: [{ key: 'CHANGE_RISK_MODE', message: 'CHANGE_RISK_MODE is set in the settings file and wins over the factory definition file (factory.json, definition name acme-widgets)', fix: 'npm run factory -- config unset CHANGE_RISK_MODE   # lets the factory definition file (factory.json) decide; keep it to override on purpose' }],
    });
  });

  it('should fail with every problem when the definition is invalid', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET, FACTORY_DEFINITION: 'factory.json' } });
    const file = makeMockDefinitionFile(context.cwd, '{"schemaVersion":2,"name":"acme widgets"}');

    const result = configCheck(context);

    expect({ exitCode: result.exitCode, valid: result.data.valid, messages: result.problems.map((problem) => problem.message), fix: result.problems[0]?.fix }).toEqual({
      exitCode: 1,
      valid: false,
      messages: [`FACTORY_DEFINITION (${file}): schemaVersion: Invalid input: expected 1`, `FACTORY_DEFINITION (${file}): name: must be a plain id: 1 to 100 letters, digits, dots, dashes or underscores`],
      fix: `npm run factory -- definition validate --file '${file}'   # lists each field to change`,
    });
  });

  it('should not print ok above the definition problems when only the definition is invalid', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET, FACTORY_DEFINITION: 'factory.json' } });
    makeMockDefinitionFile(context.cwd, '{}');

    expect(formatText(configCheck(context)).split('\n')[1]).toBe('the factory definition is not valid; the other settings were checked without it:');
  });

  it('should give a config unset Fix when the settings file names a missing definition', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(context.envFile, 'FACTORY_DEFINITION=factory.json\n', { mode: 0o600 });

    expect(configCheck(context).problems).toEqual([
      { key: 'FACTORY_DEFINITION', message: `FACTORY_DEFINITION (${path.join(context.cwd, 'factory.json')}): (root): file not found`, fix: 'npm run factory -- config unset FACTORY_DEFINITION   # or create the file it names' },
    ]);
  });
});

describe('configCheck text with FACTORY_DEFINITION', () => {
  it('should name the file FACTORY_DEFINITION points at when it is not factory.json', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET, FACTORY_DEFINITION: 'acme.definition.json', CHANGE_RISK_MODE: 'off' } });
    makeMockDefinitionFile(context.cwd, undefined, 'acme.definition.json');

    expect(configCheck(context).notes).toEqual([{ key: 'CHANGE_RISK_MODE', message: 'CHANGE_RISK_MODE is set in the shell and wins over the factory definition file (acme.definition.json, definition name acme-widgets)', fix: 'unset CHANGE_RISK_MODE   # lets the factory definition file (acme.definition.json) decide; keep it to override on purpose' }]);
  });

  it('should print a NOTE line and its Fix when the shell wins over the definition', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET, FACTORY_DEFINITION: 'factory.json', CHANGE_RISK_MODE: 'off' } });
    makeMockDefinitionFile(context.cwd);

    expect(formatText(configCheck(context)).split('\n').slice(-2)).toEqual(['NOTE CHANGE_RISK_MODE is set in the shell and wins over the factory definition file (factory.json, definition name acme-widgets)', '  Fix: unset CHANGE_RISK_MODE   # lets the factory definition file (factory.json) decide; keep it to override on purpose']);
  });
});
