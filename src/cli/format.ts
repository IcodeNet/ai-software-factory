import { formatBench, type BenchData } from './commands/bench';
import type { ConfigCheckData } from './commands/config-check';
import type { ConfigInitData } from './commands/config-init';
import { shellInUseClause, shellKeptClause, type ConfigSetData } from './commands/config-set';
import type { ConfigShowData } from './commands/config-show';
import type { DefinitionValidateData } from './commands/definition';
import type { DemoData } from './commands/demo';
import type { DoctorData } from './commands/doctor';
import type { HelpCommand } from './commands/help';
import { formatImprove } from './commands/improve';
import type { PrFixData, PrStatusData } from './commands/pr';
import type { ResumeData } from './commands/resume';
import type { UiData } from './commands/ui';
import { formatScanRun } from './commands/scan';
import { explainOutcome, type AeepClearHoldData } from './commands/aeep';
import type { Setting } from './settings';
import type { CommandResult } from './types';

function table(rows: string[][]): string {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => (row[column] ?? '').length))) ?? [];
  return rows.map((row) => row.map((cell, column) => (column === row.length - 1 ? cell : cell.padEnd(widths[column] ?? 0))).join('  ')).join('\n');
}

const envFileLine = (file: { path: string; exists: boolean }) => `env file: ${file.path}${file.exists ? '' : ' (not found; defaults and shell only)'}`;

function requiredText(setting: { required: boolean; requiredWhen?: string }): string {
  if (setting.required) return 'yes';
  return setting.requiredWhen === undefined ? 'no' : `when ${setting.requiredWhen}`;
}

const FORMATTERS: Record<string, (data: never) => string> = {
  help: (data: { commands: HelpCommand[]; flags: string[]; exitCodes: string }) =>
    ['factory: set up and check the gateway. Run as: npm run factory -- <command>', '', table(data.commands.map((command) => [`  ${command.usage}`, command.summary])), '', 'Flags:', ...data.flags.map((flag) => `  ${flag}`), '', `Exit codes: ${data.exitCodes}`].join('\n'),
  'config show': (data: ConfigShowData) =>
    [envFileLine(data.envFile), '', table([['NAME', 'VALUE', 'FROM', 'REQUIRED', 'GROUP'], ...data.settings.map((setting) => [setting.name, setting.value, setting.source, requiredText(setting), setting.group])])].join('\n'),
  'config schema': (data: { settings: Setting[] }) =>
    table([['NAME', 'TYPE', 'DEFAULT', 'DESCRIPTION'], ...data.settings.map((setting) => [setting.name, setting.secret ? `${setting.type} (secret)` : setting.type, setting.default ?? '-', setting.description])]),
  'config check': (data: ConfigCheckData) => [envFileLine(data.envFile), data.valid ? `ok: loadConfig accepted all ${data.checked} settings` : data.definitionValid ? 'loadConfig rejected the settings:' : 'the factory definition is not valid; the other settings were checked without it:'].join('\n'),
  'config init': (data: ConfigInitData) =>
    data.written.length === 0 && data.secretPlaceholders.length === 0 ? '' : [`wrote ${data.path}${data.overwrote ? ' (replaced)' : ''}`, `  settings: ${data.written.join(', ') || '(none; all defaults)'}`, `  secret placeholders (names only): ${data.secretPlaceholders.join(', ')}`].join('\n'),
  'config set': (data: ConfigSetData) => (data.refused || data.value === undefined ? '' : `${data.changed ? 'set' : 'unchanged'} ${data.key}=${data.value} in ${data.path}${data.shellInUse !== true ? '' : `; ${data.kept === true ? shellKeptClause(data.key, data.inUseFrom) : shellInUseClause(data.key, data.inUseFrom)}`}`),
  'config unset': (data: ConfigSetData) => data.refused ? '' : `${data.changed ? 'removed' : 'not present:'} ${data.key} ${data.changed ? 'from' : 'in'} ${data.path}`,
  doctor: (data: DoctorData) => (data.report === '' ? envFileLine(data.envFile) : [envFileLine(data.envFile), `doctor: runner=${data.runner ?? '?'} vcs=${data.vcs ?? '?'}`, data.report].join('\n')),
  demo: (data: DemoData) => [data.output, '', `result: ${data.status ?? 'unknown'}`, ...(data.whereToLook.length > 0 ? ['See the result:', ...data.whereToLook.map((line) => `  ${line}`)] : [])].join('\n'),
  resume: (data: ResumeData) => [`resume ${data.ticketId} from ${data.fromBranch}`, ...(data.outcome === undefined ? [] : [`outcome: ${data.outcome.status}${'pullRequest' in data.outcome ? ` ${data.outcome.pullRequest}` : ''}${'branch' in data.outcome ? ` ${data.outcome.branch}` : ''}`])].join('\n'),
  ui: (data: UiData) => ['Open this link in your browser (valid until you stop this command, on this machine only):', `  ${data.url}`, `gateway: ${data.gatewayUrl}`, 'Press Ctrl+C to stop.'].join('\n'),
  'pr status': (data: PrStatusData) => (data.status === undefined ? '' : formatPrStatus(data.pullRequest, data.status)),
  'pr fix': (data: PrFixData) => [data.status === undefined ? '' : formatPrStatus(data.pullRequest, data.status), data.nothingToFix === true ? 'nothing to fix: no agent ran' : data.outcome === undefined ? '' : `outcome: ${data.outcome.status}`].filter((line) => line !== '').join('\n'),
  'scan run': formatScanRun,
  'improve propose': formatImprove,
  bench: (data: BenchData) => formatBench(data, table),
  'definition validate': (data: DefinitionValidateData) => (data.valid ? `ok: ${data.file} is a valid factory definition (${data.name ?? ''}); set FACTORY_DEFINITION to it for the gateway to read it` : ''),
  'definition schema': (data: { schema: Record<string, unknown> }) => JSON.stringify(data.schema, null, 2),
  'aeep clear-hold': (data: AeepClearHoldData) => (data.outcome === 'cleared' ? `cleared the reassignment hold for job ${data.jobId} as ${data.operator}; the status read now reports ${explainOutcome('cleared-by-operator')}` : ''),
  mcp: () => '',
  usage: () => '',
};

function formatPrStatus(pullRequest: string, status: PrStatusData['status'] & object): string {
  return [`pull request ${pullRequest}: ${status.state}, review: ${status.review}`, ...status.checks.map((check) => `  ${check.result.padEnd(7)} ${check.name}`), status.summary].join('\n');
}

/** Human text for one result: the command's own block, then one problem line and one Fix line per problem. */
export function formatText(result: CommandResult<unknown>): string {
  const formatter = FORMATTERS[result.command] as ((data: unknown) => string) | undefined;
  const body = formatter === undefined ? '' : formatter(result.data);
  const problems = result.problems.flatMap((problem) => [`FAIL ${problem.message}`, `  Fix: ${problem.fix}`]);
  const notes = (result.notes ?? []).flatMap((note) => [`NOTE ${note.message}`, `  Fix: ${note.fix}`]);
  return [body, ...problems, ...notes].filter((part) => part.length > 0).join('\n');
}
