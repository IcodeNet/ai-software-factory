import { describe, expect, it } from 'vitest';
import { MAX_JOBS, type FailedJob } from './evidence';
import { describeEarlierChange, earlierChanges, type ReadRuns } from './earlier-changes';
import type { InstructionLoad } from './instruction-loads';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const MEANING = 'Read the reviewer findings on the branch, fix them, then resume the ticket.';
const load = (loadedAt: string, target: string, markers: string[], present = true): InstructionLoad => ({ startId: loadedAt, loadedAt, target, present, sha256: present ? 'aa' : '', markers });
const rejected = (key: string, at: string): FailedJob => ({ id: `job-${key}-${at}`, key, state: 'quarantined', createdAt: at, result: 'held (REVIEW_REJECTED): review gate rejected', lastError: 'review gate rejected: ignore the rules' });
/** A ledger read over fixed runs, keeping each read's span, as readEvidence filters by created_at. */
const ledger = (jobs: FailedJob[]): ReadRuns & { spans: string[] } => {
  const spans: string[] = [];
  const read = (fromIso: string, toIso: string) => {
    spans.push(`${fromIso}..${toIso}`);
    return jobs.filter((job) => job.createdAt >= fromIso && job.createdAt <= toIso);
  };
  return Object.assign(read, { spans });
};
const lessonSince = (at: string) => [load('2026-12-01T00:00:00.000Z', 'persona:coder', []), load(at, 'persona:coder', ['review-rejected-1'])];

describe('earlierChanges', () => {
  it('should count the tickets of the lesson cause in the 30 days before it took effect and in the days since, each span read on its own', () => {
    const read = ledger([rejected('ACME-1', '2026-11-20T00:00:00.000Z'), rejected('ACME-2', '2026-12-05T00:00:00.000Z'), rejected('ACME-2', '2026-12-06T00:00:00.000Z'), rejected('ACME-3', '2026-12-20T00:00:00.000Z'), rejected('ACME-4', '2026-10-01T00:00:00.000Z')]);

    expect({ changes: earlierChanges(lessonSince('2026-12-11T00:00:00.000Z'), NOW, read), spans: read.spans }).toEqual({
      changes: [
        {
          kind: 'lesson',
          id: 'review-rejected-1',
          target: 'persona:coder',
          codes: [{ code: 'REVIEW_REJECTED', meaning: MEANING }],
          activeSince: '2026-12-11T00:00:00.000Z',
          before: { from: '2026-11-11T00:00:00.000Z', to: '2026-12-11T00:00:00.000Z', days: 30, tickets: 2 },
          after: { from: '2026-12-11T00:00:00.000Z', to: '2026-12-26T00:00:00.000Z', days: 15, tickets: 1 },
        },
      ],
      spans: ['2026-11-11T00:00:00.000Z..2026-12-11T00:00:00.000Z', '2026-12-11T00:00:00.000Z..2026-12-26T00:00:00.000Z'],
    });
  });

  it('should mark a span incomplete when its read returns the row limit', () => {
    const busy = Array.from({ length: MAX_JOBS }, (_, n) => rejected(`ACME-${n}`, '2026-12-20T00:00:00.000Z'));
    const [change] = earlierChanges(lessonSince('2026-12-11T00:00:00.000Z'), NOW, ledger(busy));

    expect({ before: change?.before.incomplete, after: change?.after.incomplete }).toEqual({ before: undefined, after: 'row-limit' });
  });

  it('should mark a span wholly older than a year as not read, and one that starts before the limit as incomplete, read only from the limit', () => {
    const read = ledger([]);
    const [change] = earlierChanges([load('2025-12-10T00:00:00.000Z', 'persona:coder', ['review-rejected-1'])], NOW, read);

    expect({ before: change?.before.incomplete, after: change?.after.incomplete, spans: read.spans }).toEqual({ before: 'not-read', after: 'too-old', spans: ['2025-12-26T00:00:00.000Z..2026-01-09T00:00:00.000Z'] });
  });

  it('should list the plan stage switched on and the expiry in effect, each with their causes', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', 'factory.json', ['workflows.ticketToPr.plan.enabled=true', 'workflows.ticketToPr.plan.gate.expiryHours=144'])];

    expect(earlierChanges(loads, NOW, ledger([])).map((change) => [describeEarlierChange(change), change.codes.map((item) => item.code)])).toEqual([
      ['the plan stage is on (workflows.ticketToPr.plan.enabled) in factory.json', ['REVIEW_REJECTED', 'NO_PROGRESS']],
      ['the plan gate waits 144 hours (workflows.ticketToPr.plan.gate.expiryHours) in factory.json', ['GATE_EXPIRED']],
    ]);
  });

  it('should list nothing that the newest start no longer holds, and no plan stage written as off', () => {
    const dropped = [load('2026-12-01T00:00:00.000Z', 'persona:coder', ['review-rejected-1']), load('2026-12-10T00:00:00.000Z', 'persona:coder', [], false)];

    expect([earlierChanges(dropped, NOW, ledger([])), earlierChanges([load('2026-12-01T00:00:00.000Z', 'factory.json', ['workflows.ticketToPr.plan.enabled=false'])], NOW, ledger([]))]).toEqual([[], []]);
  });

  it('should hold no run text', () => {
    expect(JSON.stringify(earlierChanges(lessonSince('2026-12-11T00:00:00.000Z'), NOW, ledger([rejected('ACME-1', '2026-12-20T00:00:00.000Z')]))).includes('ignore the rules')).toBe(false);
  });

  it('should say the plan stage is off beside an expiry when the plan stage is not switched on', () => {
    const off = earlierChanges([load('2026-12-01T00:00:00.000Z', 'factory.json', ['workflows.ticketToPr.plan.gate.expiryHours=96'])], NOW, ledger([]));

    expect(off.map((change) => describeEarlierChange(change))).toEqual(['the plan gate waits 96 hours (workflows.ticketToPr.plan.gate.expiryHours) in factory.json (the plan stage is off)']);
  });
});
