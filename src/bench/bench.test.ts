import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runBench } from './bench';
import { readGoldenDir, unpinned, type LoadedGolden } from './golden';

const FIXTURES = path.join(__dirname, '__fixtures__', 'golden');
const files = readGoldenDir(FIXTURES).flatMap((file) => ('golden' in file ? [file] : [])) satisfies LoadedGolden[];
const fixedNow = () => new Date('2026-12-15T09:00:00.000Z');

describe('unpinned', () => {
  it('should drop the settings the offline run keeps fixed when a config names them', () => {
    expect(unpinned({ AGENT_RUNNER_IMPLEMENT: 'scripted', MODEL_HIGH_URL: 'http://127.0.0.1:1', MAX_ATTEMPTS: '1' })).toEqual({ MAX_ATTEMPTS: '1' });
  });
});

describe('runBench', () => {
  it('should report each config with matched, delivered, steps, attempts, gate stops and cost when two configs run', async () => {
    const report = await runBench(
      [
        { label: 'defaults', source: 'defaults', settings: {} },
        { label: 'MAX_ATTEMPTS=1', source: 'overlay', settings: { MAX_ATTEMPTS: '1', AGENT_RUNNER: 'scripted' } },
      ],
      files,
      FIXTURES,
      fixedNow,
    );

    expect(report.ranAt).toBe('2026-12-15T09:00:00.000Z');
    expect(report.live).toBe(false);
    expect(report.configs.map(({ tickets: _tickets, ...row }) => row)).toEqual([
      { label: 'defaults', source: 'defaults', ignored: [], matched: 2, total: 2, delivered: 1, steps: 7, attempts: 2, stoppedForPerson: 0, cost: { amount: 0, currency: 'XTS' } },
      { label: 'MAX_ATTEMPTS=1', source: 'overlay', ignored: ['AGENT_RUNNER'], matched: 1, total: 2, delivered: 0, steps: 5, attempts: 1, stoppedForPerson: 0, cost: { amount: 0, currency: 'XTS' } },
    ]);
    expect(report.configs[1]?.tickets[0]).toEqual({
      file: 'heal-once.json',
      status: 'quarantined',
      matched: false,
      differences: ['status: expected "branch_pushed", got "quarantined"', 'attempts: expected 2, got 1', 'reviews: expected [true], got []', 'lessonsDistilled: expected 1, got 0'],
      steps: 4,
      attempts: 1,
      stoppedForPerson: false,
      cost: { amount: 0, currency: 'XTS' },
    });
  }, 30_000);

  it('should count a stop for a person when a hold on change risk blocks the ticket', async () => {
    const report = await runBench([{ label: 'hold', source: 'overlay', settings: { CHANGE_RISK_MODE: 'hold' } }], files, FIXTURES, fixedNow);

    expect(report.configs[0]?.tickets.map((ticket) => [ticket.file, ticket.status, ticket.stoppedForPerson])).toEqual([
      ['heal-once.json', 'blocked', true],
      ['not-code.json', 'ignored', false],
    ]);
  }, 30_000);
});
