import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCommand } from './run-command';

describe('runCommand', () => {
  it('should name the missing folder when the working folder does not exist', async () => {
    const missing = path.join(fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'run-command-')), 'gone');

    const result = await runCommand('git', ['--version'], { cwd: missing });

    expect(result.stderr).toContain(`the folder ${missing} does not exist, so git could not start there`);
  });

  it('should keep the original message when the program itself is not installed', async () => {
    const result = await runCommand('no-such-program-xyz', [], { cwd: process.cwd() });

    expect(result.stderr).toMatch(/^\nspawn no-such-program-xyz E(NOENT|ACCES)$/);
  });

  it('should return exit code 0 and the output when the command succeeds', async () => {
    const result = await runCommand('node', ['-e', "console.log('hi')"], { cwd: process.cwd() });

    expect([result.exitCode, result.stdout.trim()]).toEqual([0, 'hi']);
  });

  it('should run git in the folder it is given when the caller is a git hook that exports GIT_DIR', async () => {
    const folder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'run-command-'));
    const elsewhere = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'run-command-'));
    await runCommand('git', ['init', '--quiet'], { cwd: folder });

    const result = await runCommand('git', ['rev-parse', '--absolute-git-dir'], { cwd: folder, env: { ...process.env, GIT_DIR: path.join(elsewhere, 'not-a-repo'), GIT_WORK_TREE: elsewhere } });

    expect([result.exitCode, fs.realpathSync(result.stdout.trim())]).toEqual([0, fs.realpathSync(path.join(folder, '.git'))]);
  });

  it('should run git in the folder it is given when no environment is passed and the process itself has GIT_DIR set', async () => {
    const folder = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'run-command-'));
    const elsewhere = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'run-command-'));
    await runCommand('git', ['init', '--quiet'], { cwd: folder });
    const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = path.join(elsewhere, 'not-a-repo');
    process.env.GIT_WORK_TREE = elsewhere;

    try {
      const result = await runCommand('git', ['rev-parse', '--absolute-git-dir'], { cwd: folder });

      expect([result.exitCode, fs.realpathSync(result.stdout.trim())]).toEqual([0, fs.realpathSync(path.join(folder, '.git'))]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
