import { describe, expect, it } from 'vitest';
import type { Finding } from '../ports/scanner';
import type { DryRunDraft, TicketDraft, TicketRef } from '../ports/ticket';
import { atLeast, byPriority, draftFor, reportFindings, type ReportDeps, type ReportOptions } from './report';

const finding = (fingerprint: string, severity: Finding['severity'] = 'medium', extra: Partial<Finding> = {}): Finding => ({ fingerprint, title: `Gap ${fingerprint}`, body: 'Plain description', severity, ...extra });

const OPTIONS: ReportOptions = { scannerId: 'mutation', dimension: 'testing', project: 'sample-org/shop', ticketType: 'Task', minSeverity: 'low', maxTickets: 3, dryRun: false, runId: 'scan-1' };

interface Fakes {
  deps: ReportDeps;
  created: TicketDraft[];
  held: Set<string>;
  released: string[];
}

function makeFakes(options: { failFor?: string } = {}): Fakes {
  const created: TicketDraft[] = [];
  const held = new Set<string>();
  const released: string[] = [];
  function create(draft: TicketDraft, mode: { dryRun: true }): Promise<DryRunDraft>;
  function create(draft: TicketDraft, mode?: { dryRun?: false }): Promise<TicketRef>;
  async function create(draft: TicketDraft, mode?: { dryRun?: boolean }): Promise<TicketRef | DryRunDraft> {
    if (mode?.dryRun === true) return { mode: 'dry-run', draft, wouldSend: {}, warnings: [] };
    if (options.failFor !== undefined && draft.correlationId.endsWith(options.failFor)) throw new Error('tracker said 503');
    created.push(draft);
    return { ref: `SHOP-${created.length}`, url: `https://tracker.example/SHOP-${created.length}` };
  }
  const deps: ReportDeps = {
    ticket: { create },
    dedupe: {
      claim: (fingerprint) => {
        if (held.has(fingerprint)) return { duplicate: true, firstEventId: 'earlier', firstSeenAt: '2026-10-24T00:00:00.000Z', duplicates: 1 };
        held.add(fingerprint);
        return { duplicate: false };
      },
      seen: (fingerprint) => held.has(fingerprint),
      release: (fingerprint) => {
        held.delete(fingerprint);
        released.push(fingerprint);
      },
    },
  };
  return { deps, created, held, released };
}

describe('atLeast and byPriority', () => {
  it.each([
    ['high', 'low', true],
    ['low', 'medium', false],
    ['medium', 'medium', true],
  ] as const)('should say %s is at least %s: %s', (severity, floor, expected) => {
    expect(atLeast(severity, floor)).toBe(expected);
  });

  it('should order the highest severity first and break ties by fingerprint', () => {
    expect([finding('b', 'low'), finding('a', 'high'), finding('c', 'high')].sort(byPriority).map((each) => each.fingerprint)).toEqual(['a', 'c', 'b']);
  });
});

describe('draftFor', () => {
  it('should label the ticket as a scan ticket with the dimension and scanner', () => {
    expect(draftFor(finding('x'), OPTIONS).labels).toEqual(['factory-scan', 'testing', 'mutation']);
  });

  it('should name the file and the scan in the body when the finding has a file', () => {
    expect(draftFor(finding('x', 'medium', { file: 'src/a.ts' }), OPTIONS).body).toBe('Plain description\n\nFile: src/a.ts\n\nFound by the mutation scan (testing).');
  });

  it('should set priority high only for a high finding', () => {
    expect([draftFor(finding('x', 'high'), OPTIONS).priority, draftFor(finding('y', 'low'), OPTIONS).priority]).toEqual(['high', undefined]);
  });

  it('should trace the ticket to the scan run through the correlation id', () => {
    expect(draftFor(finding('mut:a:1'), OPTIONS).correlationId).toBe('scan-1:mut:a:1');
  });
});

describe('reportFindings', () => {
  it('should create a ticket for each new finding and record it', async () => {
    const fakes = makeFakes();

    const report = await reportFindings([finding('a'), finding('b')], OPTIONS, fakes.deps);

    expect([report.created.map((each) => each.ref?.ref), fakes.created.length]).toEqual([['SHOP-1', 'SHOP-2'], 2]);
  });

  it('should not create a second ticket when the same gap is found again on a later run', async () => {
    const fakes = makeFakes();
    await reportFindings([finding('a')], OPTIONS, fakes.deps);

    const second = await reportFindings([finding('a')], { ...OPTIONS, runId: 'scan-2' }, fakes.deps);

    expect([second.created.length, second.duplicates.map((each) => each.fingerprint), fakes.created.length]).toEqual([0, ['a'], 1]);
  });

  it('should stop at the per-run cap and hold the rest back, highest severity first', async () => {
    const fakes = makeFakes();

    const report = await reportFindings([finding('a', 'low'), finding('b', 'high'), finding('c', 'medium')], { ...OPTIONS, maxTickets: 2 }, fakes.deps);

    expect([report.created.map((each) => each.fingerprint), report.heldBack.map((each) => each.fingerprint)]).toEqual([['b', 'c'], ['a']]);
  });

  it('should ticket a held-back gap on the next run because it was never claimed', async () => {
    const fakes = makeFakes();
    await reportFindings([finding('a'), finding('b')], { ...OPTIONS, maxTickets: 1 }, fakes.deps);

    const next = await reportFindings([finding('a'), finding('b')], { ...OPTIONS, maxTickets: 1, runId: 'scan-2' }, fakes.deps);

    expect(next.created.map((each) => each.fingerprint)).toEqual(['b']);
  });

  it('should list findings below the severity floor and not ticket them', async () => {
    const fakes = makeFakes();

    const report = await reportFindings([finding('a', 'low'), finding('b', 'high')], { ...OPTIONS, minSeverity: 'medium' }, fakes.deps);

    expect([report.belowSeverity.map((each) => each.fingerprint), report.created.map((each) => each.fingerprint)]).toEqual([['a'], ['b']]);
  });

  it('should count the same fingerprint once when a scanner prints it twice', async () => {
    const fakes = makeFakes();

    await reportFindings([finding('a'), finding('a')], OPTIONS, fakes.deps);

    expect(fakes.created).toHaveLength(1);
  });

  it('should release the fingerprint and report the failure when the tracker refuses, so the next run retries', async () => {
    const fakes = makeFakes({ failFor: 'a' });

    const report = await reportFindings([finding('a')], OPTIONS, fakes.deps);

    expect([report.failed, fakes.released, fakes.held.size]).toEqual([[{ fingerprint: 'a', reason: 'tracker said 503' }], ['scan:mutation:a'], 0]);
  });

  it('should count a refused ticket against the cap so a down tracker is not hammered', async () => {
    const fakes = makeFakes({ failFor: 'a' });

    const report = await reportFindings([finding('a', 'high'), finding('b', 'low')], { ...OPTIONS, maxTickets: 1 }, fakes.deps);

    expect([report.failed.length, report.heldBack.map((each) => each.fingerprint)]).toEqual([1, ['b']]);
  });

  describe('in a dry run', () => {
    it('should show the drafts and send nothing to the tracker', async () => {
      const fakes = makeFakes();

      const report = await reportFindings([finding('a')], { ...OPTIONS, dryRun: true }, fakes.deps);

      expect([report.dryRun, report.created.map((each) => each.draft.title), fakes.created.length]).toEqual([true, ['Gap a'], 0]);
    });

    it('should claim nothing, so running it again shows the same drafts', async () => {
      const fakes = makeFakes();
      await reportFindings([finding('a')], { ...OPTIONS, dryRun: true }, fakes.deps);

      const again = await reportFindings([finding('a')], { ...OPTIONS, dryRun: true }, fakes.deps);

      expect([again.created.length, fakes.held.size]).toEqual([1, 0]);
    });

    it('should skip a gap that already has a real ticket', async () => {
      const fakes = makeFakes();
      await reportFindings([finding('a')], OPTIONS, fakes.deps);

      const preview = await reportFindings([finding('a'), finding('b')], { ...OPTIONS, dryRun: true }, fakes.deps);

      expect([preview.duplicates.map((each) => each.fingerprint), preview.created.map((each) => each.fingerprint)]).toEqual([['a'], ['b']]);
    });
  });
});
