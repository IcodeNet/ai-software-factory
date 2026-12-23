import type { CommandResult } from '../types';

export interface HelpCommand {
  usage: string;
  summary: string;
}

/** One registry, read by `help` and by the tests that check every command is listed. */
export const COMMANDS: HelpCommand[] = [
  { usage: 'doctor', summary: 'Check the tools and files the current settings need.' },
  { usage: 'config show', summary: 'List every setting: value or (default), required, group. Secrets: set / not set.' },
  { usage: 'config check', summary: 'Validate the shell plus the env file; each problem has a Fix line.' },
  { usage: 'config schema', summary: 'Every setting with type, default and description.' },
  { usage: 'config init [--set KEY=VALUE]... [--force]', summary: 'Write a starter env file with non-secret values only.' },
  { usage: 'config set KEY=VALUE', summary: 'Change one non-secret setting in the env file.' },
  { usage: 'config unset KEY', summary: 'Remove one non-secret setting from the env file.' },
  { usage: 'definition validate [--file PATH]', summary: 'Check a factory.json definition (default ./factory.json) against its schema. The gateway reads it when FACTORY_DEFINITION names it.' },
  { usage: 'definition schema', summary: 'Print the JSON Schema of factory.json, for editors and review tools.' },
  { usage: 'demo', summary: 'Run the offline sample ticket and say where to see the result.' },
  { usage: 'scan run', summary: 'Run every gap scanner once, now. A dry run by default: it shows the tickets it would make and sends none.' },
  { usage: 'improve propose [--days N] [--open-pr]', summary: 'Read failed and held runs and lesson outcomes, group causes that repeat on 3 or more tickets, and propose changes to factory.json with the runs as evidence. A dry run by default; --open-pr opens one pull request that changes only the definition, never merged by the factory.' },
  { usage: 'resume --ticket FILE [--from BRANCH] [--job KEY]', summary: 'Continue a quarantined ticket from its branch: no first agent run; prepare, verify, review and PR run again. With the job ledger on, the outcome is recorded under KEY (default: the ticket id), which clears the held item.' },
  { usage: 'pr status --pr N', summary: 'Read one GitHub pull request: its checks and reviews, in plain words. Changes nothing.' },
  { usage: 'pr fix --ticket FILE --pr N', summary: 'If a check failed or a reviewer asked for changes, run one repair on the ticket branch and update the same pull request. Does nothing when the pull request is fine.' },
  { usage: 'aeep clear-hold --job ID --operator NAME --reason TEXT', summary: 'Clear an AEEP reassignment hold after a revoked attempt, once you have checked the code host. Needs AEEP_OPERATOR_TOKEN, the same value as the gateway; the gateway records who, when and why.' },
  { usage: 'bench [--definition FILE]... [--overlay KEY=VALUE[;KEY=VALUE]]... [--golden DIR] [--out FILE]', summary: 'Run the golden tickets offline under the defaults and under each definition or overlay, and compare matched tickets, steps, attempts, tickets stopped for a person and cost. --out saves the report as JSON.' },
  { usage: 'ui [--port N]', summary: 'Start the local setup page, doctor and live run monitor; prints a private link.' },
  { usage: 'mcp', summary: 'Start the read-only factory MCP server on stdin and stdout, for a chat app or coding agent to start: what waits on you, metrics, job status, definition check. Prints nothing itself.' },
  { usage: 'help', summary: 'Show this list.' },
];

export const GLOBAL_FLAGS = [
  '--json             one JSON object on stdout',
  '--file <path>      settings file to read and write (default ./.env, or $FACTORY_ENV_FILE); for definition validate, the definition file',
  '--days <n>         improve propose: how many days of runs to read (default 30, at most 365)',
  '--open-pr          improve propose: open the pull request instead of a dry run',
  '--port, --runner, --vcs, --decision, --repo-path  shortcuts for config init',
];

export const EXIT_CODES = '0 ok, 1 problems found, 2 bad usage';

export function helpCommand(): CommandResult<{ commands: HelpCommand[]; flags: string[]; exitCodes: string }> {
  return { command: 'help', exitCode: 0, data: { commands: COMMANDS, flags: GLOBAL_FLAGS, exitCodes: EXIT_CODES }, problems: [] };
}
