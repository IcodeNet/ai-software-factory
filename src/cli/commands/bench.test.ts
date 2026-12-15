import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMockCliContext, MOCK_SECRET_VALUE } from '../__mocks__/makeMockCliContext.mock';
import { makeMockDefinitionFile } from '../__mocks__/makeMockDefinitionFile.mock';
import { formatText } from '../format';
import { runCli } from '../run';
import { benchCommand } from './bench';

const FIXTURES = path.join(__dirname, '..', '..', 'bench', '__fixtures__', 'golden');
const fixedNow = () => new Date('2026-12-15T09:00:00.000Z');

describe('benchCommand', () => {
  it('should refuse --live and run nothing when it is given', async () => {
    const result = await benchCommand(makeMockCliContext(), { live: true });

    expect(result).toEqual({ command: 'bench', exitCode: 1, data: {}, problems: [{ message: 'live benchmark runs are not built yet: a live run would start real agents and cost money, so this version runs offline only', fix: 'npm run factory -- bench   # without --live' }] });
  });

  it('should exit 1 with a schema Fix when an overlay names an unknown setting', async () => {
    const result = await benchCommand(makeMockCliContext(), { golden: FIXTURES, overlays: ['ACME_SPEED=fast'] });

    expect(result.problems).toEqual([{ message: '--overlay "ACME_SPEED": not a KEY=VALUE pair with a known setting name', fix: 'npm run factory -- config schema   # lists every setting name and the values it takes' }]);
  });

  it('should refuse a secret in an overlay and never echo its value when one is given', async () => {
    const result = await benchCommand(makeMockCliContext(), { golden: FIXTURES, overlays: [`WEBHOOK_SECRET=${MOCK_SECRET_VALUE}`] });

    expect(result.exitCode).toBe(1);
    expect(JSON.stringify(result)).not.toContain(MOCK_SECRET_VALUE);
    expect(result.problems[0]?.fix).toBe('remove WEBHOOK_SECRET from --overlay');
  });

  it('should exit 1 with a validate Fix when a definition is not valid', async () => {
    const context = makeMockCliContext();
    const file = makeMockDefinitionFile(context.cwd, '{"schemaVersion":1}', 'acme.json');

    const result = await benchCommand(context, { golden: FIXTURES, definitions: ['acme.json'] });

    expect(result.problems).toEqual([{ message: `--definition ${file}: name: Invalid input: expected string, received undefined`, fix: `npm run factory -- definition validate --file '${file}'` }]);
  });

  it('should exit 1 when the golden folder does not exist', async () => {
    const context = makeMockCliContext();

    const result = await benchCommand(context, { golden: 'missing' });

    expect(result.problems).toEqual([{ message: `--golden ${path.join(context.cwd, 'missing')}: folder not found`, fix: 'npm run factory -- bench   # leave out --golden to use the shipped set' }]);
  });

  it('should run the defaults and the definition, save the report and print a table when --out is given', async () => {
    const context = makeMockCliContext();
    makeMockDefinitionFile(context.cwd);

    const result = await benchCommand(context, { golden: FIXTURES, definitions: ['factory.json'], out: 'bench.json' }, fixedNow);

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(context.cwd, 'bench.json'), 'utf8')).configs.map((row: { label: string; matched: number }) => [row.label, row.matched])).toEqual([
      ['defaults', 2],
      ['acme-widgets (factory.json)', 2],
    ]);
    expect(formatText(result)).toBe(
      [
        `Benchmark of 2 golden tickets from ${FIXTURES}, offline (scripted agent, no network, no cost).`,
        '',
        'CONFIG                       MATCHED  DELIVERED  STEPS  ATTEMPTS  GATE STOPS  COST',
        'defaults                     2/2      1          7      2         0           0 XTS',
        'acme-widgets (factory.json)  2/2      1          7      2         0           0 XTS',
        '',
        'MATCHED: tickets that ended exactly as their golden file expects. DELIVERED: ended with a pull request or a pushed branch.',
        'STEPS: workflow steps started. ATTEMPTS: agent edit-and-verify rounds. GATE STOPS: tickets that waited for a person or a hook blocked.',
        'COST: from the price list in COST_PRICING_PATH; the example list uses XTS, a test currency code that is not real money.',
        '',
        `saved to ${path.join(context.cwd, 'bench.json')}`,
      ].join('\n'),
    );
  }, 30_000);
});

describe('runCli bench', () => {
  it('should pass repeated --overlay flags through when the command line has two', async () => {
    const context = makeMockCliContext();

    const { result } = await runCli(['bench', '--golden', FIXTURES, '--overlay', 'ACME_ONE=1', '--overlay', 'ACME_TWO=2'], {}, context.cwd);

    expect(result.problems.map((problem) => problem.message)).toEqual(['--overlay "ACME_ONE": not a KEY=VALUE pair with a known setting name', '--overlay "ACME_TWO": not a KEY=VALUE pair with a known setting name']);
  });
});
