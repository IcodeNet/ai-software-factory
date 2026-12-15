import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteJobLedger } from '../../ledger/job-ledger';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { formatText } from '../format';
import { runCli } from '../run';
import { improveProposeCommand } from './improve';

const NOW = new Date('2026-12-15T12:00:00.000Z');
const DEFINITION = '{"schemaVersion":1,"name":"acme-widgets","agents":{"timeoutMs":900000}}';

/** A context whose database holds `held` timed-out tickets, with factory.json in the folder. */
function contextWithRuns(held: number) {
  const base = makeMockCliContext();
  const db = path.join(base.cwd, 'factory.db');
  let n = 0;
  const ledger = new SqliteJobLedger(db, { journalMode: 'DELETE', now: () => new Date('2026-12-10T00:00:00.000Z'), newId: () => `job-${++n}` });
  for (let i = 1; i <= held; i += 1) ledger.recordFinished(`ACME-${i}`, { source: 'file', summary: 'Acme widget', payload: {} }, 'quarantined', `held (AGENT_TIMED_OUT): agent run timed out; kept on quarantine/acme-${i}`);
  ledger.close();
  fs.writeFileSync(path.join(base.cwd, 'factory.json'), DEFINITION);
  return { ...base, env: { SQLITE_DB_PATH: db } };
}

const deps = { now: () => NOW };

describe('improveProposeCommand', () => {
  it('should print a report with the change and its evidence when a cause repeats', () => {
    const context = contextWithRuns(3);

    const result = improveProposeCommand(context, {}, deps);

    expect({ exitCode: result.exitCode, text: formatText(result) }).toEqual({
      exitCode: 0,
      text: [
        'Improvement proposal for the last 30 days (a report: nothing was changed)',
        `Failed or held runs read: 3, from ${path.join(context.cwd, 'factory.db')}`,
        '  note: the lesson store is missing or older than its missed count, so no lesson outcomes were read',
        '',
        'Causes that repeated on 3 or more tickets:',
        '  AGENT_TIMED_OUT on 3 tickets. What it means: Run it again. If it repeats, raise the agent time limit or split the ticket.',
        '    evidence: job job-1, ticket acme-1, quarantined at 2026-12-10T00:00:00.000Z, kept on quarantine/acme-1',
        '    evidence: job job-2, ticket acme-2, quarantined at 2026-12-10T00:00:00.000Z, kept on quarantine/acme-2',
        '    evidence: job job-3, ticket acme-3, quarantined at 2026-12-10T00:00:00.000Z, kept on quarantine/acme-3',
        '    proposed change: agent time limit (agents.timeoutMs) from 900000 to 1800000, that is 15 minutes to 30 minutes. Agent runs kept hitting the time limit; doubling it (at most 240 minutes) gives long tickets room to finish',
        `To apply it, change ${path.join(context.cwd, 'factory.json')} by pull request, then check it with: npm run factory -- definition validate --file '${path.join(context.cwd, 'factory.json')}'`,
      ].join('\n'),
    });
  });

  it('should list a rare cause and propose nothing when it hit only two tickets', () => {
    const context = contextWithRuns(2);

    const result = improveProposeCommand(context, {}, deps);

    expect({ exitCode: result.exitCode, rare: result.data.proposal.rare, changes: result.data.proposal.changes }).toEqual({ exitCode: 0, rare: [{ code: 'AGENT_TIMED_OUT', tickets: 2 }], changes: [] });
  });

  it('should exit 1 with a validate Fix when factory.json is not valid', () => {
    const context = contextWithRuns(3);
    fs.writeFileSync(path.join(context.cwd, 'factory.json'), '{"schemaVersion":1,"name":"acme widgets"}');

    const result = improveProposeCommand(context, {}, deps);

    expect({ exitCode: result.exitCode, fix: result.problems[0]?.fix }).toEqual({ exitCode: 1, fix: `npm run factory -- definition validate --file '${path.join(context.cwd, 'factory.json')}'` });
  });

  it('should name the shell value and propose no factory.json change when the shell sets AGENT_TIMEOUT_MS', () => {
    const context = contextWithRuns(3);

    const result = improveProposeCommand({ ...context, env: { ...context.env, AGENT_TIMEOUT_MS: '600000' } }, {}, deps);

    expect({ changes: result.data.proposal.changes, line: formatText(result).split('\n').find((line) => line.includes('proposed change')) }).toEqual({
      changes: [],
      line: '    proposed change: none; the setting is outside factory.json. AGENT_TIMEOUT_MS, the agent time limit in milliseconds, is 600000 (10 minutes) in the shell or the settings file, which wins over factory.json. Raise it there, or remove it there and set agents.timeoutMs in factory.json.',
    });
  });

  it('should name the settings file value when .env sets AGENT_TIMEOUT_MS', () => {
    const context = contextWithRuns(3);
    fs.writeFileSync(context.envFile, 'AGENT_TIMEOUT_MS=1200000\n');

    const result = improveProposeCommand(context, {}, deps);

    expect(result.data.proposal.localAdvice.map((item) => item.advice.split(' in the shell')[0])).toEqual(['AGENT_TIMEOUT_MS, the agent time limit in milliseconds, is 1200000 (20 minutes)']);
  });

  it('should be a usage error when --days is out of range', async () => {
    const context = makeMockCliContext();

    const { result } = await runCli(['improve', 'propose', '--days', '400'], context.env, context.cwd);

    expect({ exitCode: result.exitCode, problems: result.problems }).toEqual({ exitCode: 2, problems: [{ message: '--days must be a whole number from 1 to 365, not "400"', fix: 'npm run factory -- improve propose --days 30' }] });
  });
});

