import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../lib/run-command';
import { ScannerUnavailableError } from '../ports/scanner';
import { createCommandScanner, failureReason, parseFindings, splitCommand } from './command-scanner';

const GOOD = '{"fingerprint":"mut:src/a.ts:12","title":"Survived mutant in a.ts","body":"Changing > to >= was not caught","severity":"high","file":"src/a.ts"}';
const OTHER = '{"fingerprint":"mut:src/b.ts:3","title":"Survived mutant in b.ts","body":"","severity":"low"}';

describe('parseFindings', () => {
  it('should keep every valid line when the output has two findings', () => {
    expect(parseFindings(`${GOOD}\n${OTHER}\n`, 10).findings.map((finding) => finding.fingerprint)).toEqual(['mut:src/a.ts:12', 'mut:src/b.ts:3']);
  });

  it('should count a line that is not JSON as rejected and still keep the valid ones', () => {
    expect(parseFindings(`progress 40%\n${GOOD}`, 10)).toMatchObject({ rejected: 1, findings: [{ fingerprint: 'mut:src/a.ts:12' }] });
  });

  it.each([
    ['a missing field', '{"fingerprint":"x","title":"t","severity":"low"}'],
    ['a severity that is not allowed', '{"fingerprint":"x","title":"t","body":"","severity":"urgent"}'],
    ['an extra field', '{"fingerprint":"x","title":"t","body":"","severity":"low","run":"rm -rf /"}'],
    ['an empty fingerprint', '{"fingerprint":"","title":"t","body":"","severity":"low"}'],
    ['a JSON array', '[1,2]'],
    ['plain text', 'hello'],
  ])('should reject a line with %s', (_name, line) => {
    expect(parseFindings(line, 10)).toEqual({ findings: [], rejected: 1 });
  });

  it('should skip blank lines without counting them as rejected', () => {
    expect(parseFindings(`\n  \n${GOOD}\n\n`, 10).rejected).toBe(0);
  });

  it('should stop keeping findings at the limit when the scanner prints more', () => {
    expect(parseFindings(`${GOOD}\n${OTHER}\n${GOOD}`, 2).findings).toHaveLength(2);
  });
});

describe('splitCommand', () => {
  it.each([
    ['npx stryker run', ['npx', 'stryker', 'run']],
    ['node "my scan.js" --json', ['node', 'my scan.js', '--json']],
    ["tool 'a b' c", ['tool', 'a b', 'c']],
    ['', []],
  ])('should split %j into %j', (text, expected) => {
    expect(splitCommand(text)).toEqual(expected);
  });

  it('should not treat a pipe or dollar sign as anything special', () => {
    expect(splitCommand('echo $HOME | cat')).toEqual(['echo', '$HOME', '|', 'cat']);
  });
});

describe('createCommandScanner', () => {
  const run = (stdout: string, exitCode = 0, stderr = ''): CommandRunner => vi.fn<CommandRunner>(async () => ({ exitCode, stdout, stderr }));

  it('should report the findings the command prints when it succeeds', async () => {
    const scanner = createCommandScanner('mutation', { dimension: 'testing', command: ['npx', 'stryker'], timeoutMs: 1000, runner: run(GOOD) });

    expect((await scanner.scan('/repo')).findings).toHaveLength(1);
  });

  it('should still report findings when the tool exits non-zero but printed findings', async () => {
    const scanner = createCommandScanner('mutation', { dimension: 'testing', command: ['npx', 'stryker'], timeoutMs: 1000, runner: run(GOOD, 1) });

    expect((await scanner.scan('/repo')).findings).toHaveLength(1);
  });

  it('should throw ScannerUnavailableError with the last error line when the tool fails and prints nothing', async () => {
    const scanner = createCommandScanner('mutation', { dimension: 'testing', command: ['npx', 'stryker'], timeoutMs: 1000, runner: run('', 127, 'sh: stryker: not found') });

    await expect(scanner.scan('/repo')).rejects.toThrow('scanner mutation unavailable: sh: stryker: not found');
  });

  it('should run the program with its arguments in the repository folder, with the timeout', async () => {
    const runner = run('');
    const scanner = createCommandScanner('mutation', { dimension: 'testing', command: ['npx', 'stryker', 'run'], timeoutMs: 5000, runner });

    await scanner.scan('/repo');

    expect(vi.mocked(runner).mock.calls[0]).toEqual(['npx', ['stryker', 'run'], { cwd: '/repo', timeoutMs: 5000 }]);
  });

  it('should refuse an empty command', async () => {
    const scanner = createCommandScanner('mutation', { dimension: 'testing', command: [], timeoutMs: 1000, runner: run('') });

    await expect(scanner.scan('/repo')).rejects.toBeInstanceOf(ScannerUnavailableError);
  });

  it('should not start the command when the scan was already cancelled', async () => {
    const runner = run(GOOD);
    const scanner = createCommandScanner('mutation', { dimension: 'testing', command: ['npx', 'stryker'], timeoutMs: 1000, runner });

    await expect(scanner.scan('/repo', AbortSignal.abort())).rejects.toThrow('cancelled');
    expect(runner).not.toHaveBeenCalled();
  });

  it('should carry its id and dimension so the report can name them', () => {
    const scanner = createCommandScanner('design-rules', { dimension: 'design', command: ['x'], timeoutMs: 1000, runner: run('') });

    expect([scanner.id, scanner.dimension]).toEqual(['design-rules', 'design']);
  });
});

describe('failureReason', () => {
  const NODE_CRASH = ['node:internal/modules/cjs/loader:1386', '  throw err;', '  ^', '', 'Error: Cannot find module \'/x/my-scan.js\'', '    at Function._resolveFilename (node:internal/modules/cjs/loader:1383:15)', '', 'Node.js v22.20.0'].join('\n');

  it('should name the missing module instead of the Node version footer', () => {
    expect(failureReason(NODE_CRASH, 1)).toBe("Error: Cannot find module '/x/my-scan.js'");
  });

  it('should use the last line when no line mentions an error', () => {
    expect(failureReason('starting\nbad things happened', 2)).toBe('bad things happened');
  });

  it('should fall back to the exit code when stderr is empty', () => {
    expect(failureReason('', 3)).toBe('exit code 3');
  });

  it('should fall back to the exit code when stderr has only a version footer', () => {
    expect(failureReason('\nNode.js v22.20.0\n', 1)).toBe('exit code 1');
  });
});
