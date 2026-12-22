import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Chaos: the real gateway process started against a database path the disk refuses. Each case must exit 1 with one
 * plain line that names the problem and the way out, and no stack trace.
 */

const ROOT = path.resolve(__dirname, '..', '..');
const TSX = path.join(ROOT, 'node_modules/.bin/tsx');
// Root ignores folder permissions, so a read-only folder refuses nothing; the cases below that do not need
// permissions cover the same code paths for every user.
const RUNNING_AS_ROOT = process.getuid?.() === 0;
let work: string;

beforeAll(() => {
  work = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'startup-chaos-'));
  fs.mkdirSync(path.join(work, 'readonly'), { mode: 0o555 });
  fs.writeFileSync(path.join(work, 'afile'), 'x');
  fs.mkdirSync(path.join(work, 'adir'));
});

afterAll(() => {
  fs.chmodSync(path.join(work, 'readonly'), 0o755);
  fs.rmSync(work, { recursive: true, force: true });
});

function startWithDatabase(dbPath: string): { code: number | null; stderr: string; stdout: string } {
  const result = spawnSync(TSX, [path.join(ROOT, 'src/gateway/index.ts')], {
    cwd: work,
    timeout: 20_000,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      HOME: work,
      WEBHOOK_SECRET: 'chaos-secret-0123456789',
      DECISION_PROVIDER: 'keyword',
      MODEL_LOW_PROVIDER: 'fake',
      MODEL_HIGH_PROVIDER: 'fake',
      AGENT_RUNNER: 'scripted',
      AGENT_RUNNER_SCRIPT_DIR: work,
      VCS_PROVIDER: 'none',
      LOG_LEVEL: 'silent',
      REPO_PATH: path.join(work, 'repo'),
      PORT: '3979',
      SQLITE_DB_PATH: dbPath,
    },
  });
  return { code: result.status, stderr: result.stderr.trim(), stdout: result.stdout.trim() };
}

describe('when the database path is refused by the disk', () => {
  it.each([
    ['is a folder, not a file', () => path.join(work, 'adir'), 'could not start: SQLITE_CANTOPEN: the database file cannot be opened. Check that its folder exists and is writable (SQLITE_DB_PATH).'],
    ['has a file where a folder should be', () => path.join(work, 'afile', 'm.db'), 'could not start: EEXIST: a file already exists where a folder is needed. Remove or move that file, or choose another path.'],
    ['sits below a file that is used as a folder', () => path.join(work, 'afile', 'sub', 'm.db'), 'could not start: ENOTDIR: part of the path is a file, not a folder. Check the path in the setting.'],
  ])('should exit 1 with one plain line when the database path %s', { timeout: 30_000 }, (_name, dbPath, line) => {
    const run = startWithDatabase(dbPath());

    expect([run.code, run.stderr.split('\n').at(-1)]).toEqual([1, line]);
  });

  it.skipIf(RUNNING_AS_ROOT).each([
    ['sits in a read-only folder', () => path.join(work, 'readonly', 'm.db'), 'could not start: SQLITE_CANTOPEN: the database file cannot be opened. Check that its folder exists and is writable (SQLITE_DB_PATH).'],
    ['sits under a read-only parent', () => path.join(work, 'readonly', 'sub', 'm.db'), 'could not start: EACCES: permission denied. Give the user running the factory write access to that folder, or choose another folder.'],
  ])('should exit 1 with one plain line when the database path %s', { timeout: 30_000 }, (_name, dbPath, line) => {
    const run = startWithDatabase(dbPath());

    expect([run.code, run.stderr.split('\n').at(-1)]).toEqual([1, line]);
  });

  it('should print no stack trace when the database path is refused', { timeout: 30_000 }, () => {
    const run = startWithDatabase(path.join(work, 'afile', 'sub', 'm.db'));

    expect(run.code).toBe(1);
    expect(/^\s*at |SqliteError/m.test(run.stderr)).toBe(false);
    expect(/^\s*at |SqliteError/m.test(run.stdout)).toBe(false);
  });

  it.skipIf(RUNNING_AS_ROOT)('should print no stack trace when the database path is under a read-only parent', { timeout: 30_000 }, () => {
    const run = startWithDatabase(path.join(work, 'readonly', 'sub', 'm.db'));

    expect(run.code).toBe(1);
    expect(/^\s*at |SqliteError/m.test(run.stderr)).toBe(false);
    expect(/^\s*at |SqliteError/m.test(run.stdout)).toBe(false);
  });
});
