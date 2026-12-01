import { describe, expect, it } from 'vitest';
import type { Finding, ScannerPort } from '../ports/scanner';
import type { DryRunDraft, TicketDraft, TicketRef } from '../ports/ticket';
import { runDue, runScanner, type ReportSettings, type ScanRunnerDeps } from './runner';
import { INTERVAL_MS, isDue, parseSchedule, ScanRunStore } from './schedule';

const SETTINGS: ReportSettings = { project: 'sample-org/shop', ticketType: 'Task', minSeverity: 'low', maxTickets: 3, dryRun: false };
const finding = (fingerprint: string): Finding => ({ fingerprint, title: `Gap ${fingerprint}`, body: 'x', severity: 'medium' });

describe('parseSchedule', () => {
  it('should read two entries with their intervals', () => {
    expect(parseSchedule('testing=weekly, security=daily')).toEqual({ entries: [{ dimension: 'testing', interval: 'weekly' }, { dimension: 'security', interval: 'daily' }], errors: [] });
  });

  it('should give no entries and no errors for an empty value', () => {
    expect(parseSchedule('')).toEqual({ entries: [], errors: [] });
  });

  it.each([
    ['testing=yearly', 'the part after = must be one of hourly, daily, weekly, monthly'],
    ['speed=daily', 'the part before = must be one of testing, security, design, other'],
    ['testing', 'the part after = must be one of'],
    ['testing=daily,testing=weekly', 'testing is listed twice'],
    ['testing=daily=weekly', 'the part before = must be one of'],
  ])('should name the problem in %j', (text, expected) => {
    expect(parseSchedule(text).errors.join(' ')).toContain(expected);
  });

  it('should keep the good entries and report only the bad one when the list is mixed', () => {
    expect(parseSchedule('testing=weekly,oops=daily')).toMatchObject({ entries: [{ dimension: 'testing', interval: 'weekly' }], errors: [expect.stringContaining('oops=daily')] });
  });
});

describe('isDue', () => {
  const NOW = Date.parse('2026-10-24T12:00:00.000Z');

  it('should be due when the dimension never ran', () => {
    expect(isDue(undefined, 'weekly', NOW)).toBe(true);
  });

  it.each([
    ['daily', 24 * 3600 * 1000 - 1, false],
    ['daily', 24 * 3600 * 1000, true],
    ['weekly', INTERVAL_MS.weekly - 1, false],
    ['monthly', INTERVAL_MS.monthly, true],
  ] as const)('should say %s with %i ms since the last run is due: %s', (interval, since, expected) => {
    expect(isDue(NOW - since, interval, NOW)).toBe(expected);
  });

  it('should not be due when the clock went backwards', () => {
    expect(isDue(NOW + 60_000, 'daily', NOW)).toBe(false);
  });
});

describe('ScanRunStore', () => {
  function makeStore(): { store: ScanRunStore; setNow: (iso: string) => void } {
    let current = new Date('2026-10-24T09:00:00.000Z');
    return { store: new ScanRunStore(':memory:', { now: () => current }), setNow: (iso) => (current = new Date(iso)) };
  }

  it('should remember when a dimension last started, whatever the outcome', () => {
    const { store, setNow } = makeStore();
    store.start('r1', 'testing', 'mutation', false);
    store.finish('r1', { status: 'failed', error: 'boom' });
    setNow('2026-10-25T09:00:00.000Z');
    store.start('r2', 'testing', 'mutation', false);

    expect(store.lastStartMs('testing')).toBe(Date.parse('2026-10-25T09:00:00.000Z'));
  });

  it('should return nothing for a dimension that never ran', () => {
    expect(makeStore().store.lastStartMs('security')).toBeUndefined();
  });

  it('should list the newest run first with its counts', () => {
    const { store, setNow } = makeStore();
    store.start('r1', 'testing', 'mutation', true);
    store.finish('r1', { status: 'done', findings: 5, ticketsCreated: 3, heldBack: 2, duplicates: 0 });
    setNow('2026-10-24T10:00:00.000Z');
    store.start('r2', 'security', 'deps', false);

    expect(store.recent(5).map((run) => [run.id, run.status, run.findings, run.dryRun])).toEqual([['r2', 'running', 0, false], ['r1', 'done', 5, true]]);
  });

  it('should mark a run left running as failed when failInterrupted is called', () => {
    const { store } = makeStore();
    store.start('r1', 'testing', 'mutation', false);

    expect([store.failInterrupted(), store.recent(1)[0]?.status, store.recent(1)[0]?.error]).toEqual([1, 'failed', 'interrupted before it finished']);
  });
});

function makeDeps(scanners: ScannerPort[], start = '2026-10-24T09:00:00.000Z') {
  let clock = new Date(start);
  const store = new ScanRunStore(':memory:', { now: () => clock });
  const created: TicketDraft[] = [];
  const logs: string[] = [];
  let ids = 0;
  function create(draft: TicketDraft, mode: { dryRun: true }): Promise<DryRunDraft>;
  function create(draft: TicketDraft, mode?: { dryRun?: false }): Promise<TicketRef>;
  async function create(draft: TicketDraft, mode?: { dryRun?: boolean }): Promise<TicketRef | DryRunDraft> {
    if (mode?.dryRun === true) return { mode: 'dry-run', draft, wouldSend: {}, warnings: [] };
    created.push(draft);
    return { ref: `SHOP-${created.length}`, url: 'https://tracker.example' };
  }
  const held = new Set<string>();
  const deps: ScanRunnerDeps = {
    store,
    scanners,
    repoPath: '/repo',
    now: () => clock,
    newId: () => `run-${(ids += 1)}`,
    log: (message) => logs.push(message),
    ticket: { create },
    dedupe: {
      claim: (key) => {
        if (held.has(key)) return { duplicate: true, firstEventId: 'e', firstSeenAt: 'x', duplicates: 1 };
        held.add(key);
        return { duplicate: false };
      },
      seen: (key) => held.has(key),
      release: (key) => void held.delete(key),
    },
  };
  return { deps, store, created, logs, advance: (ms: number) => void (clock = new Date(clock.getTime() + ms)) };
}

const fakeScanner = (id: string, dimension: ScannerPort['dimension'], behaviour: () => Promise<{ findings: Finding[]; rejected: number }>): ScannerPort => ({ id, dimension, scan: behaviour });

describe('runScanner', () => {
  it('should record a done run with the counts and create the tickets', async () => {
    const { deps, store, created } = makeDeps([]);

    const result = await runScanner(fakeScanner('mutation', 'testing', async () => ({ findings: [finding('a'), finding('b')], rejected: 0 })), SETTINGS, deps);

    expect([result.status, created.length, store.recent(1)[0]?.ticketsCreated]).toEqual(['done', 2, 2]);
  });

  it('should turn a crashing scanner into a failed run with the reason and create no ticket', async () => {
    const { deps, store, created } = makeDeps([]);

    const result = await runScanner(fakeScanner('mutation', 'testing', async () => Promise.reject(new Error('scanner mutation unavailable: not found'))), SETTINGS, deps);

    expect([result.status, result.error, store.recent(1)[0]?.status, created.length]).toEqual(['failed', 'scanner mutation unavailable: not found', 'failed', 0]);
  });

  it('should pass on the count of lines the scanner printed that were not findings', async () => {
    const { deps } = makeDeps([]);

    const result = await runScanner(fakeScanner('mutation', 'testing', async () => ({ findings: [], rejected: 4 })), SETTINGS, deps);

    expect(result.rejectedLines).toBe(4);
  });

  it('should log counts and never the finding text', async () => {
    const { deps, logs } = makeDeps([]);

    await runScanner(fakeScanner('mutation', 'testing', async () => ({ findings: [finding('secret-gap')], rejected: 0 })), SETTINGS, deps);

    expect(logs.join(' ')).not.toContain('secret-gap');
  });
});

describe('runDue', () => {
  const ok = (id: string, dimension: ScannerPort['dimension']) => fakeScanner(id, dimension, async () => ({ findings: [finding(`${id}-1`)], rejected: 0 }));

  it('should run a scanner of a dimension that is due and none of another dimension', async () => {
    const { deps } = makeDeps([ok('mutation', 'testing'), ok('deps', 'security')]);

    const results = await runDue([{ dimension: 'testing', interval: 'weekly' }], SETTINGS, deps);

    expect(results.map((result) => result.scannerId)).toEqual(['mutation']);
  });

  it('should not run again until the interval has passed', async () => {
    const { deps, advance } = makeDeps([ok('mutation', 'testing')]);
    await runDue([{ dimension: 'testing', interval: 'weekly' }], SETTINGS, deps);
    advance(INTERVAL_MS.weekly - 1);

    const early = await runDue([{ dimension: 'testing', interval: 'weekly' }], SETTINGS, deps);
    advance(1);
    const onTime = await runDue([{ dimension: 'testing', interval: 'weekly' }], SETTINGS, deps);

    expect([early.length, onTime.length]).toEqual([0, 1]);
  });

  it('should not retry a failed scanner before the interval, so a broken tool is not run every minute', async () => {
    const { deps, advance } = makeDeps([fakeScanner('mutation', 'testing', async () => Promise.reject(new Error('down')))]);
    await runDue([{ dimension: 'testing', interval: 'daily' }], SETTINGS, deps);
    advance(60_000);

    expect(await runDue([{ dimension: 'testing', interval: 'daily' }], SETTINGS, deps)).toEqual([]);
  });

  it('should carry on with the next scanner when one fails', async () => {
    const { deps } = makeDeps([fakeScanner('broken', 'testing', async () => Promise.reject(new Error('down'))), ok('mutation', 'testing')]);

    const results = await runDue([{ dimension: 'testing', interval: 'daily' }], SETTINGS, deps);

    expect(results.map((result) => [result.scannerId, result.status])).toEqual([['broken', 'failed'], ['mutation', 'done']]);
  });

  it('should stop starting new scans once it is cancelled', async () => {
    const { deps } = makeDeps([ok('mutation', 'testing')]);

    expect(await runDue([{ dimension: 'testing', interval: 'daily' }], SETTINGS, deps, AbortSignal.abort())).toEqual([]);
  });

  it('should run nothing when the schedule is empty', async () => {
    const { deps } = makeDeps([ok('mutation', 'testing')]);

    expect(await runDue([], SETTINGS, deps)).toEqual([]);
  });
});
