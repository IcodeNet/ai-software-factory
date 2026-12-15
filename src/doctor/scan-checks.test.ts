import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkScans, realScanCheckDeps, type ScanCheckDeps } from './scan-checks';

const found: ScanCheckDeps = { programFound: () => true };
const missing: ScanCheckDeps = { programFound: () => false };
const ON = { SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'command', SCAN_COMMAND: 'npx stryker', SCAN_SCHEDULE: 'testing=weekly', PATH: '/bin' };

describe('checkScans', () => {
  it('should say nothing when scans are off', () => {
    expect(checkScans({ SCAN_ADAPTERS: 'command' }, found)).toEqual([]);
  });

  it('should pass the schedule, the command and the dry run when everything is set', () => {
    expect(checkScans(ON, found).map((check) => [check.name, check.ok])).toEqual([['scan-schedule', true], ['scan-command', true], ['scan-dry-run', true]]);
  });

  it('should fail the schedule and name the bad entry when an interval is wrong', () => {
    expect(checkScans({ ...ON, SCAN_SCHEDULE: 'testing=yearly' }, found)[0]).toMatchObject({ name: 'scan-schedule', ok: false, required: true, detail: expect.stringContaining('testing=yearly') });
  });

  it('should warn but not fail when the schedule is empty', () => {
    expect(checkScans({ ...ON, SCAN_SCHEDULE: '' }, found)[0]).toMatchObject({ name: 'scan-schedule', ok: false, required: false });
  });

  it('should fail when scans are on and no scanner is listed', () => {
    expect(checkScans({ ...ON, SCAN_ADAPTERS: '' }, found).filter((check) => check.name === 'scan-adapters')).toEqual([{ name: 'scan-adapters', ok: false, required: true, detail: 'SCAN_ADAPTERS is empty, so there is nothing to run' }]);
  });

  it('should fail and name the program when the command cannot be found', () => {
    expect(checkScans(ON, missing).find((check) => check.name === 'scan-command')).toEqual({ name: 'scan-command', ok: false, required: true, detail: 'npx was not found' });
  });

  it('should fail when the command is empty', () => {
    expect(checkScans({ ...ON, SCAN_COMMAND: '' }, found).find((check) => check.name === 'scan-command')?.detail).toBe('SCAN_COMMAND is empty');
  });

  describe('when the dry run is off', () => {
    it('should fail when there is no ticket project', () => {
      expect(checkScans({ ...ON, SCAN_DRY_RUN: 'false' }, found).find((check) => check.name === 'scan-ticket-project')).toMatchObject({ ok: false, required: true });
    });

    it('should warn when tickets would go to a local folder and not a tracker', () => {
      expect(checkScans({ ...ON, SCAN_DRY_RUN: 'false', SCAN_TICKET_PROJECT: 'SHOP', TICKET_ADAPTER: 'file' }, found).find((check) => check.name === 'scan-ticket-adapter')).toMatchObject({ ok: false, required: false });
    });

    it('should say dry-run previews work when the ticket adapter can only comment and dry run is on', () => {
      expect(checkScans({ ...ON, TICKET_ADAPTER: 'jira' }, found).find((check) => check.name === 'scan-ticket-adapter')?.detail).toBe('TICKET_ADAPTER=jira can only comment on tickets so far: dry-run previews work, but with SCAN_DRY_RUN off no scan ticket could be created');
    });

    it('should warn when the ticket adapter can only comment', () => {
      expect(checkScans({ ...ON, SCAN_DRY_RUN: 'false', SCAN_TICKET_PROJECT: 'SHOP', TICKET_ADAPTER: 'jira' }, found).find((check) => check.name === 'scan-ticket-adapter')).toMatchObject({ ok: false, required: false });
    });

    it('should not warn about the adapter when a tracker is set', () => {
      expect(checkScans({ ...ON, SCAN_DRY_RUN: 'false', SCAN_TICKET_PROJECT: 'SHOP', TICKET_ADAPTER: 'github-issues' }, found).map((check) => check.name)).not.toContain('scan-ticket-adapter');
    });
  });
});

describe('realScanCheckDeps.programFound', () => {
  it('should find a program that is on the path', () => {
    expect(realScanCheckDeps.programFound(path.basename(process.execPath), path.dirname(process.execPath))).toBe(true);
  });

  it('should not find a program that does not exist', () => {
    expect(realScanCheckDeps.programFound('no-such-program-xyz', '/usr/bin:/bin')).toBe(false);
  });

  it('should not treat a folder as a program', () => {
    expect(realScanCheckDeps.programFound('/usr/bin', '')).toBe(false);
  });
});
