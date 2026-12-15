import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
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

    expect(result.problems).toEqual([{ message: `--golden ${path.join(context.cwd, 'missing')}: not a folder`, fix: 'npm run factory -- bench   # leave out --golden to use the shipped set' }]);
  });

  it('should exit 1 when --golden names a file', async () => {
    const context = makeMockCliContext();
    fs.writeFileSync(path.join(context.cwd, 'acme.json'), '{}');

    const result = await benchCommand(context, { golden: 'acme.json' });

    expect(result.problems.map((problem) => problem.message)).toEqual([`--golden ${path.join(context.cwd, 'acme.json')}: not a folder`]);
  });

  it('should exit 1 before running when the folder for --out does not exist', async () => {
    const context = makeMockCliContext();

    const result = await benchCommand(context, { golden: FIXTURES, out: 'missing/bench.json' });

    expect(result).toEqual({
      command: 'bench',
      exitCode: 1,
      data: {},
      problems: [{ message: `--out ${path.join(context.cwd, 'missing', 'bench.json')}: the folder ${path.join(context.cwd, 'missing')} does not exist or cannot be written to`, fix: `npm run factory -- bench --out '${path.join(process.env.TMPDIR ?? '/tmp', 'bench.json')}'   # or create the folder first: mkdir -p '${path.join(context.cwd, 'missing')}'` }],
    });
  });

  it('should exit 1 before running when --out names a folder', async () => {
    const context = makeMockCliContext();

    const result = await benchCommand(context, { golden: FIXTURES, out: '.' });

    expect(result.problems).toEqual([{ message: `--out ${context.cwd}: is a folder, not a file`, fix: `npm run factory -- bench --out '${path.join(context.cwd, 'bench.json')}'` }]);
  });

  it('should exit 1 before running when an overlay names a price list that does not exist', async () => {
    const context = makeMockCliContext();

    const result = await benchCommand(context, { golden: FIXTURES, overlays: ['COST_PRICING_PATH=/acme-missing/prices.json'] });

    expect(result).toEqual({
      command: 'bench',
      exitCode: 1,
      data: {},
      problems: [{ message: `setup "COST_PRICING_PATH=/acme-missing/prices.json" cannot start: pricing file /acme-missing/prices.json is invalid: ENOENT: no such file or directory, open '/acme-missing/prices.json'`, fix: "ls -l '/acme-missing/prices.json'   # check that the price list exists, is readable and is valid JSON" }],
    });
  });

  it('should point the Fix at the price list when a definition names one that does not exist', async () => {
    const context = makeMockCliContext();
    const file = makeMockDefinitionFile(context.cwd, '{"schemaVersion":1,"name":"acme-widgets","limits":{"cost":{"pricingPath":"/acme-missing/prices.json"}}}');

    const result = await benchCommand(context, { golden: FIXTURES, definitions: ['factory.json'] });

    expect(result.problems.map((problem) => problem.fix)).toEqual(["ls -l '/acme-missing/prices.json'   # check that the price list exists, is readable and is valid JSON"]);
    expect(file).toBe(path.join(context.cwd, 'factory.json'));
  });

  it('should keep the results and exit 1 when the report cannot be written after the run', async () => {
    const context = makeMockCliContext();
    const failingWrite = () => {
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    };

    const result = await benchCommand(context, { golden: FIXTURES, out: 'bench.json' }, { now: fixedNow, writeFile: failingWrite });

    expect(result.exitCode).toBe(1);
    expect(result.data.configs?.map((row) => [row.label, row.matched])).toEqual([['defaults', 2]]);
    expect(result.problems).toEqual([{ message: `--out ${path.join(context.cwd, 'bench.json')}: the report could not be saved (ENOSPC); the results above are complete`, fix: `npm run factory -- bench --json > '${path.join(process.env.TMPDIR ?? '/tmp', 'bench.json')}'   # with the same --definition and --overlay flags` }]);
  }, 30_000);

  it('should say "it had no effect" in the note when a setup names one pinned setting', async () => {
    const result = await benchCommand(makeMockCliContext(), { golden: FIXTURES, overlays: ['AGENT_RUNNER=scripted;MAX_ATTEMPTS=2'] });

    expect(result.notes?.map((note) => note.message)).toEqual(['AGENT_RUNNER=scripted;MAX_ATTEMPTS=2 sets AGENT_RUNNER, which the offline benchmark keeps fixed, so it had no effect']);
  }, 30_000);

  it('should run the defaults and the definition, save the report and print a table when --out is given', async () => {
    const context = makeMockCliContext();
    makeMockDefinitionFile(context.cwd);

    const result = await benchCommand(context, { golden: FIXTURES, definitions: ['factory.json'], out: 'bench.json' }, { now: fixedNow });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(context.cwd, 'bench.json'), 'utf8')).configs.map((row: { label: string; matched: number }) => [row.label, row.matched])).toEqual([
      ['defaults', 2],
      ['acme-widgets (factory.json)', 2],
    ]);
    expect(formatText(result)).toBe(
      [
        `Benchmark of 2 golden tickets from ${FIXTURES}, offline (scripted agent, no network, no money spent).`,
        '',
        'CONFIG                       MATCHED GOLDEN  DELIVERED  STEPS  ATTEMPTS  STOPPED FOR A PERSON  COST',
        'defaults                     2/2             1          7      2         0                     0 XTS',
        'acme-widgets (factory.json)  2/2             1          7      2         0                     0 XTS',
        '',
        'MATCHED GOLDEN: tickets that ended exactly as their golden file expects. DELIVERED: ended with a pull request or a pushed branch.',
        'STEPS: workflow steps started. ATTEMPTS: agent edit-and-verify rounds.',
        'STOPPED FOR A PERSON: tickets that waited at a human gate or ended blocked (a change-risk hold, a hook, or a setup check).',
        'COST: priced from COST_PRICING_PATH; the example list prices the offline model at 0 in XTS, a test currency code that is not real money.',
        '',
        `saved to ${path.join(context.cwd, 'bench.json')}`,
      ].join('\n'),
    );
  }, 30_000);
});

describe('benchCommand when a ticket throws', () => {
  it('should exit 0, add a note and list the failed ticket with its error when a persona guard refuses the scripted change', async () => {
    const personas = path.join(__dirname, '..', '..', '..', 'personas');

    const result = await benchCommand(makeMockCliContext(), { golden: FIXTURES, overlays: [`REVIEWER_ADAPTER=persona-agent;PERSONAS_DIR=${personas}`] }, { now: fixedNow });

    expect(result.exitCode).toBe(0);
    expect(result.notes).toEqual([
      { message: `REVIEWER_ADAPTER=persona-agent;PERSONAS_DIR=${personas}: 1 of 2 tickets failed to run (status "failed"); the error is listed with the differences`, fix: "LOG_LEVEL=info npm run factory -- bench   # same flags; shows the pipeline's own log lines" },
    ]);
    expect(formatText(result)).toContain(`REVIEWER_ADAPTER=persona-agent;PERSONAS_DIR=${personas}, heal-once.json: status: expected "branch_pushed", got "failed"; error: persona coder changed files outside its policy: greet.js`);
  }, 30_000);
});

describe('benchCommand and secrets', () => {
  it('should mask the credentials in a URL in the label and the saved report when an overlay holds one', async () => {
    const context = makeMockCliContext();

    const result = await benchCommand(context, { golden: FIXTURES, overlays: [`MODEL_LOW_URL=https://acme:${MOCK_SECRET_VALUE}@models.example.test/v1`], out: 'bench.json' }, { now: fixedNow });

    expect(result.data.configs?.map((row) => row.label)).toEqual(['defaults', 'MODEL_LOW_URL=https://[redacted]models.example.test/v1']);
    expect(formatText(result)).not.toContain(MOCK_SECRET_VALUE);
    expect(fs.readFileSync(path.join(context.cwd, 'bench.json'), 'utf8')).not.toContain(MOCK_SECRET_VALUE);
  }, 30_000);

  it('should name no text after a ; when that part of an overlay is not a setting', async () => {
    const result = await benchCommand(makeMockCliContext(), { golden: FIXTURES, overlays: [`MAX_ATTEMPTS=1;${MOCK_SECRET_VALUE}`] });

    expect(result.problems.map((problem) => problem.message)).toEqual(['--overlay part: not a KEY=VALUE pair with a known setting name']);
  });

  it('should give a Problem with a Fix when the golden folder cannot be read', async () => {
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });

    const result = await benchCommand(makeMockCliContext(), { golden: FIXTURES });

    expect(result.problems).toEqual([{ message: `--golden ${FIXTURES}: the folder cannot be read (EACCES)`, fix: `ls -ld '${FIXTURES}'   # check that you can read the folder` }]);
  });

  it('should give a Problem with a Fix when the definition file cannot be read', async () => {
    const context = makeMockCliContext();
    const file = makeMockDefinitionFile(context.cwd);
    const read = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, options?: unknown) => {
      if (target === file) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      return read(target, options as BufferEncoding);
    }) as typeof fs.readFileSync);

    const result = await benchCommand(context, { golden: FIXTURES, definitions: ['factory.json'] });

    expect(result.problems).toEqual([{ message: `--definition ${file}: (root): file cannot be read (EACCES)`, fix: `npm run factory -- definition validate --file '${file}'` }]);
  });
});

describe('runCli bench', () => {
  it('should pass repeated --overlay flags through when the command line has two', async () => {
    const context = makeMockCliContext();

    const { result } = await runCli(['bench', '--golden', FIXTURES, '--overlay', 'ACME_ONE=1', '--overlay', 'ACME_TWO=2'], {}, context.cwd);

    expect(result.problems.map((problem) => problem.message)).toEqual(['--overlay "ACME_ONE": not a KEY=VALUE pair with a known setting name', '--overlay "ACME_TWO": not a KEY=VALUE pair with a known setting name']);
  });
});
