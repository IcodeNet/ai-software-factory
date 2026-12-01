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
});
