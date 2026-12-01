import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MOCK_SECRET_VALUE, makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { configInit } from './config-init';

describe('configInit', () => {
  it('should write non-secret values and name-only secret placeholders when the file is new', () => {
    const context = makeMockCliContext();

    const result = configInit(context, { pairs: ['PORT=4000'], force: false });

    expect(result.exitCode).toBe(0);
    expect(fs.readFileSync(context.envFile, 'utf8')).toMatch(/^PORT=4000$/m);
    expect(fs.readFileSync(context.envFile, 'utf8')).toMatch(/^# WEBHOOK_SECRET \(required\): export WEBHOOK_SECRET=/m);
  });

  it('should refuse to overwrite when the file exists and --force is not given', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=1\n');

    const result = configInit(context, { pairs: [], force: false });

    expect(result.exitCode).toBe(1);
    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('PORT=1\n');
  });

  it('should refuse and write nothing when a pair names a secret', () => {
    const context = makeMockCliContext();

    const result = configInit(context, { pairs: [`VCS_TOKEN=${MOCK_SECRET_VALUE}`], force: false });

    expect(result.exitCode).toBe(1);
    expect(fs.existsSync(context.envFile)).toBe(false);
  });
});

describe('configInit when the file already exists', () => {
  it('should refuse and point at config set first, then at --force with the backup note, when force is not given', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=3456\n');

    const result = configInit(context, { pairs: [], force: false });

    expect(result.problems[0]?.fix).toBe('npm run factory -- config set KEY=VALUE   # changes one setting and keeps the rest. Only if you want to start over: npm run factory -- config init --force   # the old file is kept as <file>.bak');
  });

  it('should leave the old file untouched when force is not given', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=3456\n');

    configInit(context, { pairs: [], force: false });

    expect(fs.readFileSync(context.envFile, 'utf8')).toBe('PORT=3456\n');
  });

  it('should keep the old settings in a .bak file when force replaces the file', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=3456\n');

    configInit(context, { pairs: [], force: true });

    expect(fs.readFileSync(`${context.envFile}.bak`, 'utf8')).toBe('PORT=3456\n');
  });

  it('should write no .bak file when the file is new', () => {
    const context = makeMockCliContext();

    configInit(context, { pairs: ['PORT=4000'], force: false });

    expect(fs.existsSync(`${context.envFile}.bak`)).toBe(false);
  });
});
