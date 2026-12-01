import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadEnvFiles } from './load-env';

const made: string[] = [];

function makeFolder(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'load-env-'));
  made.push(dir);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadEnvFiles', () => {
  it('should read a setting from .env when the shell has none', () => {
    const env: NodeJS.ProcessEnv = {};

    loadEnvFiles(env, makeFolder({ '.env': 'PORT=4972\n' }));

    expect(env.PORT).toBe('4972');
  });

  it('should never read factory.env, and report it so the gateway can warn', () => {
    const env: NodeJS.ProcessEnv = {};
    const dir = makeFolder({ 'factory.env': 'PORT=1111\n', '.env': 'MODEL_LOW_MODEL=m\n' });

    const loaded = loadEnvFiles(env, dir);

    expect([env.PORT, env.MODEL_LOW_MODEL, loaded.retired?.path]).toEqual([undefined, 'm', path.join(dir, 'factory.env')]);
  });

  it('should report nothing when no factory.env is left over', () => {
    expect(loadEnvFiles({}, makeFolder({ '.env': 'PORT=1\n' }))).toEqual({});
  });

  it('should never replace a variable the shell already has', () => {
    const env: NodeJS.ProcessEnv = { PORT: '9999' };

    loadEnvFiles(env, makeFolder({ '.env': 'PORT=2222\n' }));

    expect(env.PORT).toBe('9999');
  });

  it('should read the file named by FACTORY_ENV_FILE instead of .env', () => {
    const dir = makeFolder({ '.env': 'PORT=1111\n', 'other.env': 'PORT=3333\n' });
    const env: NodeJS.ProcessEnv = { FACTORY_ENV_FILE: 'other.env' };

    loadEnvFiles(env, dir);

    expect(env.PORT).toBe('3333');
  });

  it('should do nothing and not throw when no settings file exists', () => {
    const env: NodeJS.ProcessEnv = {};

    expect(() => loadEnvFiles(env, makeFolder({}))).not.toThrow();
    expect(env).toEqual({});
  });
});
