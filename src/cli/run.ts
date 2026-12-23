import { parseArgs } from 'node:util';
import { aeepClearHoldCommand } from './commands/aeep';
import { benchCommand } from './commands/bench';
import { configCheck } from './commands/config-check';
import { configInit } from './commands/config-init';
import { configSchema } from './commands/config-schema';
import { configSet, configUnset } from './commands/config-set';
import { configShow } from './commands/config-show';
import { definitionSchema, definitionValidate } from './commands/definition';
import { demoCommand } from './commands/demo';
import { doctorCommand } from './commands/doctor';
import { helpCommand } from './commands/help';
import { improveProposeCommand } from './commands/improve';
import { mcpCommand } from './commands/mcp';
import { prFixCommand, prStatusCommand } from './commands/pr';
import { resumeCommand } from './commands/resume';
import { scanRunCommand } from './commands/scan';
import { uiCommand } from './commands/ui';
import { resolveEnvFilePath } from './env-file';
import { UsageError, type CliContext, type CommandResult } from './types';

const OPTIONS = {
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
  file: { type: 'string' },
  force: { type: 'boolean', default: false },
  set: { type: 'string', multiple: true },
  port: { type: 'string' },
  ticket: { type: 'string' },
  from: { type: 'string' },
  job: { type: 'string' },
  pr: { type: 'string' },
  runner: { type: 'string' },
  vcs: { type: 'string' },
  decision: { type: 'string' },
  'repo-path': { type: 'string' },
  days: { type: 'string' },
  'open-pr': { type: 'boolean', default: false },
  definition: { type: 'string', multiple: true },
  overlay: { type: 'string', multiple: true },
  golden: { type: 'string' },
  out: { type: 'string' },
  live: { type: 'boolean', default: false },
  operator: { type: 'string' },
  reason: { type: 'string' },
} as const;

/** Shortcut flags for `config init`, each mapped to the setting it fills. */
const INIT_SHORTCUTS = { port: 'PORT', runner: 'AGENT_RUNNER', vcs: 'VCS_PROVIDER', decision: 'DECISION_PROVIDER', 'repo-path': 'REPO_PATH' } as const;

export interface ParsedCli {
  json: boolean;
  words: string[];
  context: CliContext;
  values: ReturnType<typeof parseCli>['values'];
}

function parseCli(argv: string[]) {
  return parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
}

export function parse(argv: string[], env: NodeJS.ProcessEnv, cwd: string): ParsedCli {
  let parsed;
  try {
    parsed = parseCli(argv);
  } catch (error) {
    throw new UsageError(error instanceof Error ? (error.message.split('. ')[0] ?? 'bad arguments') : 'bad arguments', 'npm run factory -- help');
  }
  const envFile = resolveEnvFilePath(parsed.values.file, env, cwd);
  return { json: parsed.values.json, words: parsed.positionals, context: { cwd, env, envFile }, values: parsed.values };
}

function expectWords(words: string[], count: number, usage: string): void {
  if (words.length !== count) throw new UsageError(`expected: ${usage}`, `npm run factory -- ${usage}`);
}

function initPairs(values: ParsedCli['values']): string[] {
  const shortcuts = Object.entries(INIT_SHORTCUTS).flatMap(([flag, key]) => {
    const value = values[flag as keyof typeof INIT_SHORTCUTS];
    return value === undefined ? [] : [`${key}=${value}`];
  });
  return [...shortcuts, ...(values.set ?? [])];
}

type Handler = (cli: ParsedCli) => CommandResult<unknown> | Promise<CommandResult<unknown>>;

/** Wraps a handler so a wrong word count is a usage error before anything runs. */
function exact(count: number, usage: string, handler: Handler): Handler {
  return (cli) => {
    expectWords(cli.words, count, usage);
    return handler(cli);
  };
}

const CONFIG_HANDLERS: Record<string, Handler> = {
  show: exact(2, 'config show', (cli) => configShow(cli.context)),
  check: exact(2, 'config check', (cli) => configCheck(cli.context)),
  schema: exact(2, 'config schema --json', () => configSchema()),
  init: exact(2, 'config init --set KEY=VALUE', (cli) => configInit(cli.context, { pairs: initPairs(cli.values), force: cli.values.force })),
  set: exact(3, 'config set KEY=VALUE', (cli) => configSet(cli.context, cli.words[2] ?? '')),
  unset: exact(3, 'config unset KEY', (cli) => configUnset(cli.context, cli.words[2] ?? '')),
};

const DEFINITION_HANDLERS: Record<string, Handler> = {
  validate: exact(2, 'definition validate [--file PATH]', (cli) => definitionValidate(cli.context, { file: cli.values.file })),
  schema: exact(2, 'definition schema', () => definitionSchema()),
};

const HANDLERS: Record<string, Handler> = {
  doctor: exact(1, 'doctor', (cli) => doctorCommand(cli.context)),
  demo: exact(1, 'demo', (cli) => demoCommand(cli.context)),
  resume: exact(1, 'resume --ticket FILE', (cli) => resumeCommand(cli.context, { ticket: cli.values.ticket, from: cli.values.from, job: cli.values.job })),
  improve: exact(2, 'improve propose [--days N] [--open-pr]', (cli) =>
    cli.words[1] === 'propose' ? improveProposeCommand(cli.context, { days: cli.values.days, openPr: cli.values['open-pr'] }) : Promise.reject(new UsageError(`unknown improve command "${cli.words[1] ?? ''}"; use propose`, 'npm run factory -- help')),
  ),
  scan: exact(2, 'scan run', (cli) => (cli.words[1] === 'run' ? scanRunCommand(cli.context) : Promise.reject(new UsageError(`unknown scan command "${cli.words[1] ?? ''}"; use run`, 'npm run factory -- help')))),
  pr: exact(2, 'pr status --pr N | pr fix --ticket FILE --pr N', (cli) => {
    if (cli.words[1] === 'status') return prStatusCommand(cli.context, { pr: cli.values.pr });
    if (cli.words[1] === 'fix') return prFixCommand(cli.context, { pr: cli.values.pr, ticket: cli.values.ticket });
    return Promise.reject(new UsageError(`unknown pr command "${cli.words[1] ?? ''}"; use status or fix`, 'npm run factory -- help'));
  }),
  aeep: exact(2, 'aeep clear-hold --job ID --operator NAME --reason TEXT', (cli) =>
    cli.words[1] === 'clear-hold' ? aeepClearHoldCommand(cli.context, { job: cli.values.job, operator: cli.values.operator, reason: cli.values.reason })
      : Promise.reject(new UsageError(`unknown aeep command "${cli.words[1] ?? ''}"; use clear-hold`, 'npm run factory -- help'))),
  bench: exact(1, 'bench', (cli) => benchCommand(cli.context, { definitions: cli.values.definition, overlays: cli.values.overlay, golden: cli.values.golden, out: cli.values.out, live: cli.values.live })),
  ui: exact(1, 'ui', (cli) => uiCommand(cli.context, cli.values.port === undefined ? {} : { port: cli.values.port })),
  mcp: exact(1, 'mcp', (cli) => {
    // The protocol owns stdout, so a JSON result printed after start-up would break it.
    if (cli.json) throw new UsageError('mcp takes no --json: it talks to the chat app on stdin and stdout', 'npm run factory -- mcp');
    return mcpCommand(cli.context);
  }),
  help: () => helpCommand(),
  config: (cli) => {
    const sub = cli.words[1];
    const handler = sub === undefined ? undefined : Object.hasOwn(CONFIG_HANDLERS, sub) ? CONFIG_HANDLERS[sub] : undefined;
    if (handler === undefined) throw new UsageError(`unknown config command "${sub ?? ''}"; use show, check, schema, init, set or unset`, 'npm run factory -- help');
    return handler(cli);
  },
  definition: (cli) => {
    const sub = cli.words[1];
    const handler = sub === undefined ? undefined : Object.hasOwn(DEFINITION_HANDLERS, sub) ? DEFINITION_HANDLERS[sub] : undefined;
    if (handler === undefined) throw new UsageError(`unknown definition command "${sub ?? ''}"; use validate or schema`, 'npm run factory -- help');
    return handler(cli);
  },
};

/** Parses and runs one command. Usage errors come back as exit 2, never as a throw. */
export async function runCli(argv: string[], env: NodeJS.ProcessEnv, cwd: string): Promise<{ json: boolean; result: CommandResult<unknown> }> {
  const wantsJson = argv.includes('--json');
  try {
    const cli = parse(argv, env, cwd);
    const name = cli.words[0] ?? 'help';
    if (cli.values.help) return { json: cli.json, result: helpCommand() };
    const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : undefined;
    if (handler === undefined) throw new UsageError(`unknown command "${name}"`, 'npm run factory -- help');
    return { json: cli.json, result: await handler(cli) };
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    return { json: wantsJson, result: { command: 'usage', exitCode: 2, data: {}, problems: [{ message: error.message, fix: error.fix }] } };
  }
}
