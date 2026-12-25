import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadScanConfig } from '../config/env';
import { AGENT_RUN_OK } from '../ports/agent-runner';
import { buildScanners, wireScans } from './wire';

const BASE = { SCAN_COMMAND_DIMENSION: 'security' as const, SCAN_TIMEOUT_MS: 1000, SCAN_MAX_TICKETS_PER_RUN: 3 };

describe('buildScanners', () => {
  it('should build nothing when no scanner is listed', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: [], SCAN_COMMAND: undefined })).toEqual([]);
  });

  it('should build a command scanner of the chosen kind', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: ['command'], SCAN_COMMAND: 'node scan.js' }).map((scanner) => [scanner.id, scanner.dimension])).toEqual([['command', 'security']]);
  });

  it('should build a stryker scanner of the testing kind', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: ['stryker'], SCAN_COMMAND: undefined }).map((scanner) => [scanner.id, scanner.dimension])).toEqual([['stryker', 'testing']]);
  });

  it('should build both in the order listed in the code when both are listed', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: ['command', 'stryker'], SCAN_COMMAND: 'node scan.js' }).map((scanner) => scanner.id)).toEqual(['command', 'stryker']);
  });

  it('should skip the command scanner when it is listed but has no command', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: ['command'], SCAN_COMMAND: undefined })).toEqual([]);
  });

  it('should build an agent scanner of the design kind when an agent runner is given', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: ['agent'], SCAN_COMMAND: undefined }, async () => AGENT_RUN_OK).map((scanner) => [scanner.id, scanner.dimension])).toEqual([['agent', 'design']]);
  });

  it('should skip the agent scanner when there is no agent runner, as in the CLI', () => {
    expect(buildScanners({ ...BASE, SCAN_ADAPTERS: ['agent'], SCAN_COMMAND: undefined })).toEqual([]);
  });
});

describe('wireScans idle rule', () => {
  function startWith(isBusy: () => boolean) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-scans-'));
    const config = loadScanConfig({ SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'agent', SCAN_SCHEDULE: 'design=hourly', SQLITE_DB_PATH: path.join(dir, 'f.db'), REPO_PATH: dir, TICKET_DIR: dir });
    const runAgent = vi.fn(async () => AGENT_RUN_OK);
    const info = vi.fn();
    const scans = wireScans(config, { info, warn: vi.fn() }, { runAgent, isBusy });
    scans.start();
    return { info, scans };
  }

  it('should skip the scheduled scan while a ticket is queued or running', () => {
    const { info, scans } = startWith(() => true);

    expect(info).toHaveBeenCalledWith({}, 'scan tick skipped: a ticket is queued or running');
    scans.close();
  });

  it('should run the scheduled scan when the factory is idle', () => {
    const { info, scans } = startWith(() => false);

    expect(info).not.toHaveBeenCalledWith({}, 'scan tick skipped: a ticket is queued or running');
    scans.close();
  });
});

describe('wireScans shared tick', () => {
  const setup = (env: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wire-tick-'));
    return loadScanConfig({ ...env, SQLITE_DB_PATH: path.join(dir, 'f.db'), REPO_PATH: dir, TICKET_DIR: dir });
  };

  it('should run the shared task on start even when scans are off, and start no scan', async () => {
    const everyTick = vi.fn(async () => undefined);
    const info = vi.fn();
    const scans = wireScans(setup({}), { info, warn: vi.fn() }, { everyTick });
    scans.start();
    expect(everyTick).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalledWith({}, 'scan tick skipped: a ticket is queued or running');
    scans.close();
  });

  it('should run the shared task and reach no scan step on a tick when scans are off', async () => {
    const everyTick = vi.fn(async () => undefined);
    const isBusy = vi.fn(() => true);
    const runAgent = vi.fn(async () => AGENT_RUN_OK);
    const info = vi.fn();
    const scans = wireScans(setup({ SCAN_ADAPTERS: 'agent', SCAN_SCHEDULE: 'design=hourly' }), { info, warn: vi.fn() }, { everyTick, isBusy, runAgent });
    scans.start();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(everyTick).toHaveBeenCalledTimes(1);
    expect(isBusy).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalledWith({}, 'scan tick skipped: a ticket is queued or running');
    expect(runAgent).not.toHaveBeenCalled();
    scans.close();
  });

  it('should run the shared task while a ticket is busy and log a failure without throwing', async () => {
    const warn = vi.fn();
    const everyTick = vi.fn(async () => { throw new Error('boom'); });
    const scans = wireScans(setup({ SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'agent', SCAN_SCHEDULE: 'design=hourly' }), { info: vi.fn(), warn }, { everyTick, isBusy: () => true, runAgent: async () => AGENT_RUN_OK });
    scans.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(everyTick).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ reason: 'boom' }, 'periodic task failed');
    scans.close();
  });

  it('should start nothing when scans are off and there is no shared task', () => {
    const everyTick = vi.fn(async () => undefined);
    const scans = wireScans(setup({}), { info: vi.fn(), warn: vi.fn() });
    scans.start();
    expect(everyTick).not.toHaveBeenCalled();
    scans.close();
  });

  it('should report a scan as running while runNow is going and not after it ends', async () => {
    const scans = wireScans(setup({ SCAN_ADAPTERS: 'agent' }), { info: vi.fn(), warn: vi.fn() }, { runAgent: async () => AGENT_RUN_OK });
    const before = scans.isRunning();
    const running = scans.runNow();
    const during = scans.isRunning();
    await running;
    expect([before, during, scans.isRunning()]).toEqual([false, true, false]);
    scans.close();
  });
});
