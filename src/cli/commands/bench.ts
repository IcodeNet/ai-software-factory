import fs from 'node:fs';
import path from 'node:path';
import { failureMessage, runBench, type BenchConfig, type BenchReport } from '../../bench/bench';
import { checkSetup, errorCode, GOLDEN_DIR, readGoldenDir, type GoldenFile, type LoadedGolden } from '../../bench/golden';
import { redactText } from '../../events/redact';
import { loadDefinition } from '../../definition/load';
import { definitionToSettings } from '../../definition/to-settings';
import { findSetting, looksSecretByName, validateValue } from '../settings';
import { CLI, type CliContext, type CommandResult, type Problem } from '../types';

export interface BenchOptions {
  definitions?: string[] | undefined;
  overlays?: string[] | undefined;
  golden?: string | undefined;
  out?: string | undefined;
  live?: boolean | undefined;
}

export type BenchData = Partial<BenchReport> & { savedTo?: string };

const GUIDE = 'docs/guide/benchmarks.md';

/** Single quotes keep a path with spaces as one argument when the Fix line is pasted. */
const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** Built from the parsed pairs, with credentials in a URL and token-shaped values masked, so the table and saved report never hold them. */
function overlayLabel(settings: Record<string, string>): string {
  return Object.entries(settings)
    .map(([key, value]) => `${key}=${redactText(value)}`)
    .join(';');
}

function overlayConfig(text: string): { config?: BenchConfig; problems: Problem[] } {
  const settings: Record<string, string> = {};
  const problems: Problem[] = [];
  for (const pair of text.split(';').filter((part) => part.trim() !== '')) {
    const at = pair.indexOf('=');
    const key = (at < 0 ? pair : pair.slice(0, at)).trim();
    const setting = findSetting(key);
    const fix = `${CLI} config schema   # lists every setting name and the values it takes`;
    // Text that is not a setting name may be the tail of a value split at `;`, so it is never echoed.
    const shown = /^[A-Z][A-Z0-9_]*$/.test(key) ? `"${key}"` : 'part';
    if (at < 0 || setting === undefined) problems.push({ message: `--overlay ${shown}: not a KEY=VALUE pair with a known setting name`, fix });
    else if (setting.secret || looksSecretByName(key)) problems.push({ message: `--overlay ${key}: secrets cannot be compared, because the benchmark prints every setting it lays over the defaults`, fix: `remove ${key} from --overlay` });
    else {
      const value = pair.slice(at + 1).trim();
      const issue = validateValue(key, value);
      if (issue === undefined) settings[key] = value;
      else problems.push({ message: `--overlay ${key}: ${redactText(issue)}`, fix });
    }
  }
  if (problems.length === 0 && Object.keys(settings).length === 0) problems.push({ message: '--overlay is empty', fix: `${CLI} bench --overlay MAX_ATTEMPTS=1` });
  return problems.length > 0 ? { problems } : { config: { label: overlayLabel(settings), source: 'overlay', settings }, problems };
}

function definitionConfig(cwd: string, file: string): { config?: BenchConfig; problems: Problem[] } {
  const absolute = path.resolve(cwd, file);
  const loaded = loadDefinition(absolute);
  if (!loaded.ok) return { problems: loaded.problems.map((message) => ({ message: `--definition ${absolute}: ${message}`, fix: `${CLI} definition validate --file ${quote(absolute)}` })) };
  return { config: { label: `${loaded.definition.name} (${path.basename(absolute)})`, source: 'definition', file: absolute, settings: definitionToSettings(loaded.definition) }, problems: [] };
}

function goldenSet(dir: string): { files: LoadedGolden[]; problems: Problem[] } {
  const fix = `npm run replay:golden -- ${quote(dir)}   # names each field that is wrong`;
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { files: [], problems: [{ message: `--golden ${dir}: not a folder`, fix: `${CLI} bench   # leave out --golden to use the shipped set` }] };
  let read: GoldenFile[];
  try {
    read = readGoldenDir(dir);
  } catch (error) {
    return { files: [], problems: [{ message: `--golden ${dir}: the folder cannot be read (${errorCode(error)})`, fix: `ls -ld ${quote(dir)}   # check that you can read the folder` }] };
  }
  if (read.length === 0) return { files: [], problems: [{ message: `no golden tickets (*.json) in ${dir}`, fix }] };
  const problems = read.flatMap((file) => ('problems' in file ? [{ message: `${file.name} is not a valid golden ticket: ${file.problems.join('; ')}`, fix }] : []));
  return { files: read.flatMap((file) => ('golden' in file ? [file] : [])), problems };
}

/** The report file's folder must exist and be writable, so a long run is not lost at the end. */
function outProblems(file: string): Problem[] {
  const folder = path.dirname(file);
  const fix = `${CLI} bench --out ${quote(path.join(process.env.TMPDIR ?? '/tmp', path.basename(file)))}   # or create the folder first: mkdir -p ${quote(folder)}`;
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) return [{ message: `--out ${file}: is a folder, not a file`, fix: `${CLI} bench --out ${quote(path.join(file, 'bench.json'))}` }];
  try {
    if (!fs.statSync(folder).isDirectory()) return [{ message: `--out ${file}: ${folder} is not a folder`, fix }];
    fs.accessSync(folder, fs.constants.W_OK);
    return [];
  } catch {
    return [{ message: `--out ${file}: the folder ${folder} does not exist or cannot be written to`, fix }];
  }
}

const oneLine = (text: string) => text.replace(/\s*\n\s*-?\s*/g, ' ').trim();

/** Every setup is read and wired once before anything runs; the reason is put on one line. */
function setupProblems(config: BenchConfig): Problem[] {
  const reason = checkSetup(config.settings);
  if (reason === undefined) return [];
  if (config.source === 'defaults') return [{ message: `the default setup cannot start: ${oneLine(reason)}`, fix: 'npm run replay:golden   # the same tickets with no setup; if it fails too, the checkout needs fixing (npm ci)' }];
  const pricing = config.settings.COST_PRICING_PATH;
  if (pricing !== undefined && reason.startsWith('pricing file')) return [{ message: `setup "${config.label}" cannot start: ${oneLine(redactText(reason))}`, fix: `ls -l ${quote(pricing)}   # check that the price list exists, is readable and is valid JSON` }];
  const fix = config.source === 'overlay' ? `${CLI} config schema   # lists every setting name and the values it takes` : `\${EDITOR:-vi} ${quote(config.file ?? '')}   # change the setting named above, then run the same bench command again`;
  return [{ message: `setup "${config.label}" cannot start: ${oneLine(redactText(reason))}`, fix }];
}

const plural = (keys: readonly string[]) => (keys.length === 1 ? `${keys[0] ?? ''}, which the offline benchmark keeps fixed, so it had no effect` : `${keys.join(', ')}, which the offline benchmark keeps fixed, so they had no effect`);

/**
 * Runs the golden tickets once with the code defaults, then once per --definition and per --overlay, all offline with
 * the scripted runner. A ticket that no longer matches its golden file is a difference to read, not a failure.
 */
export interface BenchDeps {
  now?: () => Date;
  writeFile?: (file: string, text: string) => void;
}

export async function benchCommand(context: CliContext, options: BenchOptions, deps: BenchDeps = {}): Promise<CommandResult<BenchData>> {
  const fail = (problems: Problem[]): CommandResult<BenchData> => ({ command: 'bench', exitCode: 1, data: {}, problems });
  if (options.live === true) return fail([{ message: 'live benchmark runs are not built yet: a live run would start real agents and cost money, so this version runs offline only', fix: `${CLI} bench   # without --live` }]);
  const goldenDir = path.resolve(context.cwd, options.golden ?? GOLDEN_DIR);
  const golden = goldenSet(goldenDir);
  const savedTo = options.out === undefined ? undefined : path.resolve(context.cwd, options.out);
  const built = [...(options.definitions ?? []).map((file) => definitionConfig(context.cwd, file)), ...(options.overlays ?? []).map(overlayConfig)];
  const inputProblems = [...golden.problems, ...(savedTo === undefined ? [] : outProblems(savedTo)), ...built.flatMap((entry) => entry.problems)];
  if (inputProblems.length > 0) return fail(inputProblems);
  const configs: BenchConfig[] = [{ label: 'defaults', source: 'defaults', settings: {} }, ...built.flatMap((entry) => (entry.config === undefined ? [] : [entry.config]))];
  const setup = configs.flatMap(setupProblems);
  if (setup.length > 0) return fail(setup);
  let report: BenchReport;
  try {
    report = await runBench(configs, golden.files, goldenDir, deps.now);
  } catch (error) {
    // A ticket that throws is recorded by runBench; this is only reached for an error outside a single ticket.
    return fail([{ message: `the benchmark stopped: ${failureMessage(error)}`, fix: `LOG_LEVEL=info ${CLI} bench   # same flags; shows the pipeline's own log lines` }]);
  }
  const notes = [
    ...report.configs.filter((row) => row.ignored.length > 0).map((row) => ({ message: `${row.label} sets ${plural(row.ignored)}`, fix: `none needed; ${GUIDE} lists what a benchmark can compare` })),
    ...report.configs.filter((row) => row.failed > 0).map((row) => ({ message: `${row.label}: ${row.failed} of ${row.total} tickets failed to run (status "failed"); the error is listed with the differences`, fix: `LOG_LEVEL=info ${CLI} bench   # same flags; shows the pipeline's own log lines` })),
  ];
  if (savedTo === undefined) return { command: 'bench', exitCode: 0, data: report, problems: [], notes };
  try {
    (deps.writeFile ?? fs.writeFileSync)(savedTo, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    // The results are still printed, so the run is not lost.
    const reason = error instanceof Error && 'code' in error ? String(error.code) : 'unknown error';
    return { command: 'bench', exitCode: 1, data: report, problems: [{ message: `--out ${savedTo}: the report could not be saved (${reason}); the results above are complete`, fix: `${CLI} bench --json > ${quote(path.join(process.env.TMPDIR ?? '/tmp', 'bench.json'))}   # with the same --definition and --overlay flags` }], notes };
  }
  return { command: 'bench', exitCode: 0, data: { ...report, savedTo }, problems: [], notes };
}

/** A table a person can read without the docs: each column is explained under it. */
export function formatBench(data: BenchData, table: (rows: string[][]) => string): string {
  if (data.configs === undefined) return '';
  const rows = data.configs.map((row) => [row.label, `${row.matched}/${row.total}`, String(row.delivered), String(row.steps), String(row.attempts), String(row.stoppedForPerson), row.cost === null ? 'not reported' : `${row.cost.amount} ${row.cost.currency}`]);
  const scored = data.configs.filter((row) => row.scorers.length > 0).map((row) => `  ${row.label}: ${row.scorers.map((tally) => `${tally.id} passed ${tally.passed} of ${tally.graded}`).join(', ')}`);
  const differing = data.configs.flatMap((row) => row.tickets.filter((ticket) => !ticket.matched).map((ticket) => `  ${row.label}, ${ticket.file}: ${ticket.differences.join('; ')}`));
  return [
    `Benchmark of ${data.configs[0]?.total ?? 0} golden tickets from ${data.goldenDir ?? ''}, offline (scripted agent, no network, no money spent).`,
    '',
    table([['CONFIG', 'MATCHED GOLDEN', 'DELIVERED', 'STEPS', 'ATTEMPTS', 'STOPPED FOR A PERSON', 'COST'], ...rows]),
    '',
    'MATCHED GOLDEN: tickets that ended exactly as their golden file expects. DELIVERED: ended with a pull request or a pushed branch.',
    'STEPS: workflow steps started. ATTEMPTS: agent edit-and-verify rounds.',
    'STOPPED FOR A PERSON: tickets that waited at a human gate or ended blocked (a change-risk hold, a hook, or a setup check).',
    ...(data.configs.some((row) => row.failed > 0) ? ['A ticket marked "failed" below threw an error during its run: it counts as not matched, the masked error is listed with it, and the other tickets still ran.'] : []),
    'COST: priced from COST_PRICING_PATH; the example list prices the offline model at 0 in XTS, a test currency code that is not real money.',
    ...(scored.length === 0 ? [] : ['', 'Run checks (scorers, ADR 0138): runs each scorer graded, and how many passed (scored at or above SCORERS_THRESHOLD).', ...scored]),
    ...(differing.length === 0 ? [] : ['', 'Tickets that differ from their golden file:', ...differing]),
    ...(data.savedTo === undefined ? [] : ['', `saved to ${data.savedTo}`]),
  ].join('\n');
}
