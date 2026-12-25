import { describe, expect, it, vi } from 'vitest';
import type { RunResult } from '../../scan/runner';
import { ScanRunStore } from '../../scan/schedule';
import type { ScanWiring } from '../../scan/wire';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { formatText } from '../format';
import { formatScanRun, scanFixFor, scanRunCommand, type ScanWirer } from './scan';

const ENV = { SCAN_ADAPTERS: 'command', SCAN_COMMAND: 'node scan.js' };

function wiring(results: RunResult[]): { wire: ScanWirer; closed: () => number } {
  let closes = 0;
  const scans: ScanWiring = { start: () => undefined, runNow: async () => results, store: new ScanRunStore(':memory:'), isRunning: () => false, close: () => void (closes += 1) };
  return { wire: () => scans, closed: () => closes };
}

const DONE: RunResult = {
  runId: 'r1',
  scannerId: 'command',
  dimension: 'testing',
  status: 'done',
  rejectedLines: 0,
  report: { total: 2, belowSeverity: [], duplicates: [], heldBack: [], failed: [], dryRun: true, created: [{ fingerprint: 'a', draft: { project: 'p', title: 'Gap a', body: 'b', type: 'Task', labels: [], correlationId: 'r1:a' } }] },
};

describe('scanRunCommand', () => {
  it('should run the scanners and report each one when the settings are valid', async () => {
    const { wire } = wiring([DONE]);

    const result = await scanRunCommand(makeMockCliContext({ env: ENV }), wire);

    expect([result.exitCode, result.data.runs[0]?.findings, result.data.runs[0]?.tickets]).toEqual([0, 2, ['Gap a']]);
  });

  it('should close the scan wiring when it is done', async () => {
    const { wire, closed } = wiring([DONE]);

    await scanRunCommand(makeMockCliContext({ env: ENV }), wire);

    expect(closed()).toBe(1);
  });

  it('should exit 1 with the reason and a Fix when a scanner failed', async () => {
    const { wire } = wiring([{ runId: 'r1', scannerId: 'command', dimension: 'testing', status: 'failed', error: 'scanner command unavailable: not found' }]);

    const result = await scanRunCommand(makeMockCliContext({ env: ENV }), wire);

    expect([result.exitCode, result.problems]).toEqual([1, [{ message: 'scan command failed: scanner command unavailable: not found', fix: 'Run the scan command by hand in the repository and read its own error; the setting is SCAN_COMMAND (npm run factory -- config show)' }]]);
  });

  it('should refuse before wiring anything when there is no scanner command', async () => {
    const wire = vi.fn<ScanWirer>();

    const result = await scanRunCommand(makeMockCliContext({ env: { SCAN_ADAPTERS: 'command' } }), wire);

    expect([result.exitCode, wire.mock.calls.length, result.problems[0]?.message]).toEqual([1, 0, 'SCAN_COMMAND is required when SCAN_ADAPTERS includes command']);
  });

  it('should work without a webhook secret', async () => {
    const { wire } = wiring([DONE]);

    expect((await scanRunCommand(makeMockCliContext({ env: ENV }), wire)).exitCode).toBe(0);
  });

  it('should ignore SCAN_ENABLED=false, because running it by hand is the point', async () => {
    const { wire } = wiring([DONE]);

    expect((await scanRunCommand(makeMockCliContext({ env: { ...ENV, SCAN_ENABLED: 'false' } }), wire)).exitCode).toBe(0);
  });
});

describe('formatScanRun', () => {
  it('should not tell the person to set the scanner when the settings were refused', () => {
    expect(formatScanRun({ envFile: { path: '.env', exists: true }, refused: true, runs: [] })).toBe('env file: .env');
  });

  it('should say what was drafted and that none were sent when it is a dry run', () => {
    expect(formatScanRun({ envFile: { path: '.env', exists: true }, refused: false, runs: [{ scanner: 'command', dimension: 'testing', status: 'done', findings: 2, ticketsCreated: 1, heldBack: 1, duplicates: 0, rejectedLines: 3, dryRun: true, tickets: ['Gap a'] }] })).toBe(
      'command (testing): done\n  2 findings, 1 ticket(s) drafted, none sent (dry run), 1 held back, 0 already ticketed, 3 output line(s) were not findings\n    - Gap a',
    );
  });

  it('should explain what to set when no scanner ran', () => {
    expect(formatScanRun({ envFile: { path: '.env', exists: false }, refused: false, runs: [] })).toContain('Set SCAN_ADAPTERS and SCAN_COMMAND');
  });

  it('should print through the shared formatter with the Fix line when a scan failed', async () => {
    const { wire } = wiring([{ runId: 'r1', scannerId: 'command', dimension: 'testing', status: 'failed', error: 'boom' }]);

    expect(formatText(await scanRunCommand(makeMockCliContext({ env: ENV }), wire))).toContain('  Fix: Run the scan command by hand in the repository and read its own error; the setting is SCAN_COMMAND (npm run factory -- config show)');
  });
});

describe('scanFixFor', () => {
  it.each([
    ['SCAN_ADAPTERS is required when SCAN_ENABLED=true (use command)', 'config set SCAN_ADAPTERS=command'],
    ['SCAN_COMMAND is required when SCAN_ADAPTERS includes command', 'config set SCAN_COMMAND='],
    ['SCAN_TICKET_PROJECT is required when SCAN_DRY_RUN=false', 'config set SCAN_TICKET_PROJECT='],
  ])('should name the setting that satisfies: %s', (issue, command) => {
    expect(scanFixFor(issue)).toContain(command);
  });

  it('should send an unknown rule to the schema', () => {
    expect(scanFixFor('something else')).toContain('config schema --json');
  });
});
