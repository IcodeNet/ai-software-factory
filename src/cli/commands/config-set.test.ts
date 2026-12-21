import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { configSet, configUnset } from './config-set';

describe('configSet', () => {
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
