import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { CommandRunner } from '../lib/run-command';
import { createStrykerScanner, findingsFromReport, severityFor } from './stryker-scanner';

const REAL_REPORT = fs.readFileSync(path.join(__dirname, '__fixtures__', 'stryker-report.json'), 'utf8');
const ok: CommandRunner = async () => ({ exitCode: 0, stdout: '', stderr: '' });

describe('findingsFromReport on a report written by a real Stryker run', () => {
  it('should make one finding for each mutant that survived and none for the killed ones', () => {
    expect(findingsFromReport(REAL_REPORT, 50).findings.map((finding) => finding.file)).toEqual(['src/total.js', 'src/total.js']);
  });

  it('should name the line and the kind of change in plain words', () => {
    expect(findingsFromReport(REAL_REPORT, 50).findings[0]).toMatchObject({
      title: 'Add a test that fails when a condition changes in total.js, line 2',
      body: expect.stringContaining('changed a condition on line 2 of src/total.js and every test still passed'),
      severity: 'high',
    });
  });

  it('should give each finding its own title so two tickets can be told apart', () => {
    expect(findingsFromReport(REAL_REPORT, 50).findings.map((finding) => finding.title)).toEqual(['Add a test that fails when a condition changes in total.js, line 2', 'Add a test that fails when a condition changes in total.js, line 7']);
  });

  it('should give the same fingerprints every time so a gap is ticketed once', () => {
    expect(findingsFromReport(REAL_REPORT, 50).findings.map((finding) => finding.fingerprint)).toEqual(['mutation:src/total.js:2:ConditionalExpression:false', 'mutation:src/total.js:7:ConditionalExpression:true']);
  });

  it('should report nothing rejected when the report is valid', () => {
    expect(findingsFromReport(REAL_REPORT, 50).rejected).toBe(0);
  });

  it('should stop at the limit', () => {
    expect(findingsFromReport(REAL_REPORT, 1).findings).toHaveLength(1);
  });
});

describe('findingsFromReport on bad input', () => {
  it.each([['not json'], ['{}'], ['{"files":{"a.js":{"mutants":[{"id":1}]}}}'], ['[]'], ['']])('should reject %j without throwing', (text) => {
    expect(findingsFromReport(text, 10)).toEqual({ findings: [], rejected: 1 });
  });

  it('should find nothing when every mutant was killed', () => {
    const report = JSON.stringify({ files: { 'a.js': { mutants: [{ id: '1', mutatorName: 'StringLiteral', status: 'Killed', location: { start: { line: 1 } } }] } } });

    expect(findingsFromReport(report, 10)).toEqual({ findings: [], rejected: 0 });
  });

  it('should keep timeouts and no-coverage mutants out, because only survivors prove a missing test', () => {
    const mutants = ['Timeout', 'NoCoverage', 'CompileError', 'Ignored'].map((status, index) => ({ id: String(index), mutatorName: 'StringLiteral', status, location: { start: { line: 1 } } }));

    expect(findingsFromReport(JSON.stringify({ files: { 'a.js': { mutants } } }), 10).findings).toEqual([]);
  });
});

describe('severityFor', () => {
  it.each([
    ['ConditionalExpression', 'high'],
    ['EqualityOperator', 'high'],
    ['StringLiteral', 'medium'],
    ['SomethingNew', 'medium'],
  ] as const)('should rate %s as %s', (mutator, expected) => {
    expect(severityFor(mutator)).toBe(expected);
  });
});

describe('createStrykerScanner', () => {
  const readReal = () => REAL_REPORT;

  it('should run the command in the repository and read the report it wrote', async () => {
    const runner = vi.fn<CommandRunner>(ok);
    const scanner = createStrykerScanner('mutation', { reportPath: 'reports/mutation/mutation.json', command: ['npx', 'stryker', 'run'], timeoutMs: 1000, runner, readFile: readReal });

    const outcome = await scanner.scan('/repo');

    expect([runner.mock.calls[0], outcome.findings.length]).toEqual([['npx', ['stryker', 'run'], { cwd: '/repo', timeoutMs: 1000 }], 2]);
  });

  it('should say its kind is testing', () => {
    expect(createStrykerScanner('mutation', { reportPath: 'r.json', command: [], timeoutMs: 1, readFile: readReal }).dimension).toBe('testing');
  });

  it('should read an existing report without running anything when the command is empty', async () => {
    const runner = vi.fn<CommandRunner>(ok);

    await createStrykerScanner('mutation', { reportPath: 'r.json', command: [], timeoutMs: 1, runner, readFile: readReal }).scan('/repo');

    expect(runner).not.toHaveBeenCalled();
  });

  it('should fail with a plain reason when the tool failed and left no report', async () => {
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: '', stderr: 'sh: stryker: not found' });
    const scanner = createStrykerScanner('mutation', { reportPath: 'does-not-exist.json', command: ['npx', 'stryker'], timeoutMs: 1000, runner });

    await expect(scanner.scan('/no-such-repo')).rejects.toThrow('scanner mutation unavailable: sh: stryker: not found');
  });

  it('should tell the person to enable the json reporter when the report is missing', async () => {
    const scanner = createStrykerScanner('mutation', { reportPath: 'reports/mutation/mutation.json', command: [], timeoutMs: 1, readFile: () => { throw new Error('ENOENT'); } });

    await expect(scanner.scan('/repo')).rejects.toThrow('check the stryker reporters include json');
  });

  it('should not start when the scan was already cancelled', async () => {
    const runner = vi.fn<CommandRunner>(ok);
    const scanner = createStrykerScanner('mutation', { reportPath: 'r.json', command: ['x'], timeoutMs: 1, runner, readFile: readReal });

    await expect(scanner.scan('/repo', AbortSignal.abort())).rejects.toThrow('cancelled');
    expect(runner).not.toHaveBeenCalled();
  });
});
