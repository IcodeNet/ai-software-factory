import fs from 'node:fs';
import path from 'node:path';
import { runBench, type BenchConfig, type BenchReport } from '../../bench/bench';
import { GOLDEN_DIR, readGoldenDir, type LoadedGolden } from '../../bench/golden';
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

function overlayConfig(text: string): { config?: BenchConfig; problems: Problem[] } {
  const settings: Record<string, string> = {};
  const problems: Problem[] = [];
  for (const pair of text.split(';').filter((part) => part.trim() !== '')) {
    const at = pair.indexOf('=');
    const key = (at < 0 ? pair : pair.slice(0, at)).trim();
    const setting = findSetting(key);
    const fix = `${CLI} config schema   # lists every setting name and the values it takes`;
    if (at < 0 || setting === undefined) problems.push({ message: `--overlay "${key}": not a KEY=VALUE pair with a known setting name`, fix });
    else if (setting.secret || looksSecretByName(key)) problems.push({ message: `--overlay ${key}: secrets cannot be compared, because the benchmark prints every setting it lays over the defaults`, fix: `remove ${key} from --overlay` });
    else {
      const value = pair.slice(at + 1).trim();
      const issue = validateValue(key, value);
      if (issue === undefined) settings[key] = value;
      else problems.push({ message: `--overlay ${key}: ${issue}`, fix });
    }
  }
  if (problems.length === 0 && Object.keys(settings).length === 0) problems.push({ message: '--overlay is empty', fix: `${CLI} bench --overlay MAX_ATTEMPTS=1` });
  return problems.length > 0 ? { problems } : { config: { label: text, source: 'overlay', settings }, problems };
}

function definitionConfig(cwd: string, file: string): { config?: BenchConfig; problems: Problem[] } {
  const absolute = path.resolve(cwd, file);
  const loaded = loadDefinition(absolute);
  if (!loaded.ok) return { problems: loaded.problems.map((message) => ({ message: `--definition ${absolute}: ${message}`, fix: `${CLI} definition validate --file '${absolute.replace(/'/g, "'\\''")}'` })) };
  return { config: { label: `${loaded.definition.name} (${path.basename(absolute)})`, source: 'definition', settings: definitionToSettings(loaded.definition) }, problems: [] };
}

function goldenSet(dir: string): { files: LoadedGolden[]; problems: Problem[] } {
  const fix = `npm run replay:golden -- '${dir.replace(/'/g, "'\\''")}'   # names each field that is wrong`;
  if (!fs.existsSync(dir)) return { files: [], problems: [{ message: `--golden ${dir}: folder not found`, fix: `${CLI} bench   # leave out --golden to use the shipped set` }] };
  const read = readGoldenDir(dir);
  if (read.length === 0) return { files: [], problems: [{ message: `no golden tickets (*.json) in ${dir}`, fix }] };
  const problems = read.flatMap((file) => ('problems' in file ? [{ message: `${file.name} is not a valid golden ticket: ${file.problems.join('; ')}`, fix }] : []));
  return { files: read.flatMap((file) => ('golden' in file ? [file] : [])), problems };
}

/**
 * Runs the golden tickets once with the default settings, then once per --definition and per --overlay, all offline
 * with the scripted runner. A ticket that no longer matches its golden file is a difference to read, not a failure.
 */
export async function benchCommand(context: CliContext, options: BenchOptions, now?: () => Date): Promise<CommandResult<BenchData>> {
  const fail = (problems: Problem[]): CommandResult<BenchData> => ({ command: 'bench', exitCode: 1, data: {}, problems });
  if (options.live === true) return fail([{ message: 'live benchmark runs are not built yet: a live run would start real agents and cost money, so this version runs offline only', fix: `${CLI} bench   # without --live` }]);
  const goldenDir = path.resolve(context.cwd, options.golden ?? GOLDEN_DIR);
  const golden = goldenSet(goldenDir);
  const built = [...(options.definitions ?? []).map((file) => definitionConfig(context.cwd, file)), ...(options.overlays ?? []).map(overlayConfig)];
  const problems = [...golden.problems, ...built.flatMap((entry) => entry.problems)];
  if (problems.length > 0) return fail(problems);
  const configs: BenchConfig[] = [{ label: 'defaults', source: 'defaults', settings: {} }, ...built.flatMap((entry) => (entry.config === undefined ? [] : [entry.config]))];
  const report = await runBench(configs, golden.files, goldenDir, now);
  const notes = report.configs
    .filter((row) => row.ignored.length > 0)
    .map((row) => ({ message: `${row.label} sets ${row.ignored.join(', ')}, which the offline benchmark keeps fixed, so they had no effect`, fix: `none needed; ${GUIDE} lists what a benchmark can compare` }));
  if (options.out === undefined) return { command: 'bench', exitCode: 0, data: report, problems: [], notes };
  const savedTo = path.resolve(context.cwd, options.out);
  fs.writeFileSync(savedTo, `${JSON.stringify(report, null, 2)}\n`);
  return { command: 'bench', exitCode: 0, data: { ...report, savedTo }, problems: [], notes };
}

/** A table a person can read without the docs: each column is explained under it. */
export function formatBench(data: BenchData, table: (rows: string[][]) => string): string {
  if (data.configs === undefined) return '';
  const rows = data.configs.map((row) => [row.label, `${row.matched}/${row.total}`, String(row.delivered), String(row.steps), String(row.attempts), String(row.gateStops), row.cost === null ? 'not reported' : `${row.cost.amount} ${row.cost.currency}`]);
  const differing = data.configs.flatMap((row) => row.tickets.filter((ticket) => !ticket.matched).map((ticket) => `  ${row.label}, ${ticket.file}: ${ticket.differences.join('; ')}`));
  return [
    `Benchmark of ${data.configs[0]?.total ?? 0} golden tickets from ${data.goldenDir ?? ''}, offline (scripted agent, no network, no cost).`,
    '',
    table([['CONFIG', 'MATCHED', 'DELIVERED', 'STEPS', 'ATTEMPTS', 'GATE STOPS', 'COST'], ...rows]),
    '',
    'MATCHED: tickets that ended exactly as their golden file expects. DELIVERED: ended with a pull request or a pushed branch.',
    'STEPS: workflow steps started. ATTEMPTS: agent edit-and-verify rounds. GATE STOPS: tickets that waited for a person or a hook blocked.',
    'COST: from the price list in COST_PRICING_PATH; the example list uses XTS, a test currency code that is not real money.',
    ...(differing.length === 0 ? [] : ['', 'Tickets that differ from their golden file:', ...differing]),
    ...(data.savedTo === undefined ? [] : ['', `saved to ${data.savedTo}`]),
  ].join('\n');
}
