import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMockCliContext } from './__mocks__/makeMockCliContext.mock';
import { effectiveEnv, formatValue, readableByOthers, readEnvFile, retiredEnvFile, removeLine, resolveEnvFilePath, upsertLine, writeFileAtomic } from './env-file';

describe('resolveEnvFilePath', () => {
  it('should use ./.env against cwd when no flag or variable is given', () => {
    expect(resolveEnvFilePath(undefined, {}, '/work')).toBe('/work/.env');
  });

  it('should prefer the flag when both the flag and FACTORY_ENV_FILE are given', () => {
    expect(resolveEnvFilePath('a.env', { FACTORY_ENV_FILE: 'b.env' }, '/work')).toBe('/work/a.env');
  });

  it('should use FACTORY_ENV_FILE when no flag is given', () => {
    expect(resolveEnvFilePath(undefined, { FACTORY_ENV_FILE: '/abs/b.env' }, '/work')).toBe('/abs/b.env');
  });
});

describe('readEnvFile', () => {
  it('should report exists false and no values when the file is missing', () => {
    expect(readEnvFile('/no/such/.env')).toEqual({ path: '/no/such/.env', exists: false, values: {} });
  });

  it('should record the error instead of throwing when the path is a folder', () => {
    const context = makeMockCliContext();

    expect(readEnvFile(context.cwd)).toEqual({ path: context.cwd, exists: true, values: {}, error: 'EISDIR' });
  });
});

describe('effectiveEnv', () => {
  it('should let the shell win when both define a key', () => {
    expect(effectiveEnv({ path: 'f', exists: true, values: { PORT: '1', LOG_LEVEL: 'warn' } }, { PORT: '2' })).toEqual({ PORT: '2', LOG_LEVEL: 'warn' });
  });
});

describe('retiredEnvFile', () => {
  it('should name a factory.env that sits beside the settings file', () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-'));
    fs.writeFileSync(path.join(dir, 'factory.env'), 'PORT=1\n');

    expect(retiredEnvFile(path.join(dir, '.env'), dir)?.path).toBe(path.join(dir, 'factory.env'));
  });

  it('should not flag factory.env when the person chose that file as the settings file', () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-'));
    fs.writeFileSync(path.join(dir, 'factory.env'), 'PORT=1\n');

    expect(retiredEnvFile(path.join(dir, 'factory.env'), dir)).toBeUndefined();
  });
});

describe('readableByOthers', () => {
  it('should be true when group or others may read the file', () => {
    const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-')), '.env');
    fs.writeFileSync(file, 'PORT=1\n');
    fs.chmodSync(file, 0o640);

    expect(readableByOthers(file)).toBe(true);
  });

  it('should be false when only the owner may read the file', () => {
    const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-')), '.env');
    fs.writeFileSync(file, 'PORT=1\n', { mode: 0o600 });

    expect(readableByOthers(file)).toBe(false);
  });
});

describe('formatValue', () => {
  it('should single-quote a value when it holds a space or #', () => {
    expect(formatValue('npm test;npm run build')).toBe("'npm test;npm run build'");
  });

  it('should leave a plain value bare when it needs no quoting', () => {
    expect(formatValue('./data/repo')).toBe('./data/repo');
  });
});

describe('upsertLine', () => {
  it('should append the key when the text does not have it', () => {
    expect(upsertLine('A=1\n', 'B', '2')).toBe('A=1\nB=2\n');
  });

  it('should replace an export-prefixed line when the key matches', () => {
    expect(upsertLine('export B=1\nC=3\n', 'B', '2')).toBe('B=2\nC=3\n');
  });

  it('should change the last line for the key when the file has two, the one the reader uses', () => {
    expect(upsertLine('B=1\nC=3\nB=4\n', 'B', '2')).toBe('B=1\nC=3\nB=2\n');
  });
});

describe('removeLine', () => {
  it('should not touch a key that only shares a prefix when removing one', () => {
    expect(removeLine('PORT=1\nPORTAL=2\n', 'PORT')).toEqual({ text: 'PORTAL=2\n', removed: true });
  });
});

describe('writeFileAtomic', () => {
  it('should leave no temp file behind and write owner-only when the write ends', () => {
    const context = makeMockCliContext();
    const file = path.join(context.cwd, 'nested', '.env');

    writeFileAtomic(file, 'PORT=1\n');

    expect(fs.readdirSync(path.dirname(file))).toEqual(['.env']);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
