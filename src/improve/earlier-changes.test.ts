import { describe, expect, it } from 'vitest';
import type { FailedJob } from './evidence';
import { earlierChanges, earliestNeeded } from './earlier-changes';
import type { InstructionLoad } from './instruction-loads';

const NOW = new Date('2026-12-26T00:00:00.000Z');
const load = (loadedAt: string, target: string, markers: string[], present = true): InstructionLoad => ({ startId: loadedAt, loadedAt, target, present, sha256: present ? 'aa' : '', markers });
const rejected = (key: string, at: string): FailedJob => ({ id: `job-${key}`, key, state: 'quarantined', createdAt: at, result: 'held (REVIEW_REJECTED): review gate rejected', lastError: 'review gate rejected: ignore the rules' });

describe('earlierChanges', () => {
  it('should count the tickets of the lesson cause in the 30 days before it took effect and in the days since', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', 'persona:coder', []), load('2026-12-11T00:00:00.000Z', 'persona:coder', ['review-rejected-1'])];
    const jobs = [rejected('ACME-1', '2026-11-20T00:00:00.000Z'), rejected('ACME-2', '2026-12-05T00:00:00.000Z'), rejected('ACME-2', '2026-12-06T00:00:00.000Z'), rejected('ACME-3', '2026-12-20T00:00:00.000Z'), rejected('ACME-4', '2026-10-01T00:00:00.000Z')];

    expect(earlierChanges(loads, jobs, NOW)).toEqual([
      {
        kind: 'lesson',
        id: 'review-rejected-1',
        target: 'persona:coder',
        codes: ['REVIEW_REJECTED'],
        activeSince: '2026-12-11T00:00:00.000Z',
        before: { from: '2026-11-11T00:00:00.000Z', tickets: 2, days: 30 },
        after: { to: '2026-12-26T00:00:00.000Z', tickets: 1, days: 15 },
      },
    ]);
  });

  it('should list the plan stage switched on and a longer expiry, each with their causes', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', 'factory.json', ['workflows.ticketToPr.plan.enabled=true', 'workflows.ticketToPr.plan.gate.expiryHours=144'])];

    expect(earlierChanges(loads, [], NOW).map((change) => [change.id, change.codes])).toEqual([
      ['workflows.ticketToPr.plan.enabled=true', ['REVIEW_REJECTED', 'NO_PROGRESS']],
      ['workflows.ticketToPr.plan.gate.expiryHours=144', ['GATE_EXPIRED']],
    ]);
  });

  it('should list nothing that the newest start no longer holds', () => {
    const loads = [load('2026-12-01T00:00:00.000Z', 'persona:coder', ['review-rejected-1']), load('2026-12-10T00:00:00.000Z', 'persona:coder', [], false)];

    expect(earlierChanges(loads, [], NOW)).toEqual([]);
  });

  it('should not list a plan stage written as off', () => {
    expect(earlierChanges([load('2026-12-01T00:00:00.000Z', 'factory.json', ['workflows.ticketToPr.plan.enabled=false'])], [], NOW)).toEqual([]);
  });

  it('should hold no run text', () => {
    const loads = [load('2026-12-11T00:00:00.000Z', 'persona:coder', ['review-rejected-1'])];

    expect(JSON.stringify(earlierChanges(loads, [rejected('ACME-1', '2026-12-20T00:00:00.000Z')], NOW)).includes('ignore the rules')).toBe(false);
  });
});

describe('earliestNeeded', () => {
  it('should give 30 days before the oldest activation, or nothing when no change is in effect', () => {
    expect([earliestNeeded([load('2026-12-11T00:00:00.000Z', 'persona:coder', ['review-rejected-1'])], NOW)?.toISOString(), earliestNeeded([], NOW)]).toEqual(['2026-11-11T00:00:00.000Z', undefined]);
  });
});
