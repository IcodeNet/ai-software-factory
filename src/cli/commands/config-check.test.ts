import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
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

    expect(configCheck(context).problems).toEqual([{ message: `${context.envFile} can be read by other users on this machine, and it may hold secrets`, fix: `chmod 600 ${context.envFile}` }]);
  });

  it('should say how to move a left-over factory.env into the settings file when one sits beside it', () => {
    const context = makeMockCliContext({ env: { WEBHOOK_SECRET: VALID_SECRET } });
    fs.writeFileSync(path.join(context.cwd, 'factory.env'), 'SCAN_ENABLED=true\n');
    const retired = path.join(context.cwd, 'factory.env');

    expect(configCheck(context).problems).toEqual([{ message: `${retired} is no longer read: the factory uses one settings file, ${context.envFile}`, fix: `{ echo; cat ${retired}; } >> ${context.envFile} && chmod 600 ${context.envFile} && rm ${retired}   # moves its settings into the one settings file` }]);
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
