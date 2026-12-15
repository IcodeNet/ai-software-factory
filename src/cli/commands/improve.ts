import fs from 'node:fs';
import path from 'node:path';
import { FACTORY_CHECKOUT_PATH } from '../../config/env';
import { loadDefinition } from '../../definition/load';
import { readEvidence } from '../../improve/evidence';
import { buildProposal, MIN_REPEATS, type Proposal } from '../../improve/propose';
import { contextEnv, effectiveEnv, readEnvFile } from '../env-file';
import { CLI, UsageError, type CliContext, type CommandResult, type Problem } from '../types';
import { DEFAULT_DEFINITION_FILE } from './definition';

export const DEFAULT_IMPROVE_DAYS = 30;
const MAX_IMPROVE_DAYS = 365;
const DAY_MS = 86_400_000;

export interface ImproveData {
  window: { from: string; to: string; days: number };
  database: string;
  definitionFile?: string;
  runsRead: number;
  notes: string[];
  proposal: Proposal;
}

export interface ImproveDeps {
  now: () => Date;
}

const DEFAULT_DEPS: ImproveDeps = { now: () => new Date() };

function parseDays(value: string | undefined): number {
  if (value === undefined) return DEFAULT_IMPROVE_DAYS;
  const days = Number(value);
  if (!Number.isInteger(days) || days < 1 || days > MAX_IMPROVE_DAYS) throw new UsageError(`--days must be a whole number from 1 to ${MAX_IMPROVE_DAYS}, not "${value}"`, `${CLI} improve propose --days ${DEFAULT_IMPROVE_DAYS}`);
  return days;
}

/** FACTORY_DEFINITION when set (relative to the folder the command was typed in), else ./factory.json when it exists. */
function definitionPath(context: CliContext, env: Record<string, string | undefined>): string | undefined {
  const named = env.FACTORY_DEFINITION?.trim();
  if (named !== undefined && named !== '') return path.resolve(context.cwd, named);
  const local = path.join(context.cwd, DEFAULT_DEFINITION_FILE);
  return fs.existsSync(local) ? local : undefined;
}

/** Reads failed and held runs and lesson outcomes, groups repeated causes and proposes changes to factory.json. Changes nothing. */
export function improveProposeCommand(context: CliContext, options: { days?: string | undefined }, deps: ImproveDeps = DEFAULT_DEPS): CommandResult<ImproveData> {
  const days = parseDays(options.days);
  const env = contextEnv(context);
  const to = deps.now();
  const from = new Date(to.getTime() - days * DAY_MS);
  // The gateway resolves a relative path from the package folder, where `npm start` runs it.
  const database = path.resolve(FACTORY_CHECKOUT_PATH, env.SQLITE_DB_PATH ?? './data/factory-memory.db');
  const evidence = readEvidence(database, from.toISOString(), to.toISOString());
  const definitionFile = definitionPath(context, env);
  const loaded = definitionFile === undefined ? undefined : loadDefinition(definitionFile);
  const definition = loaded?.ok === true ? loaded.definition : undefined;
  // The shell and the settings file without the definition: a value set there wins, so factory.json is not the place to change it.
  const local = effectiveEnv(readEnvFile(context.envFile), context.env);
  const proposal = buildProposal(evidence.jobs, evidence.lessons, definition, { AGENT_TIMEOUT_MS: local.AGENT_TIMEOUT_MS });
  const data: ImproveData = { window: { from: from.toISOString(), to: to.toISOString(), days }, database, ...(definitionFile === undefined ? {} : { definitionFile }), runsRead: evidence.jobs.length, notes: evidence.notes, proposal };
  const validateFix = `${CLI} definition validate --file '${definitionFile ?? DEFAULT_DEFINITION_FILE}'`;
  const problems: Problem[] = [
    ...(loaded?.ok === false ? [{ message: `${definitionFile ?? ''} is not a valid factory definition: ${loaded.problems.join('; ')}`, fix: validateFix }] : []),
    ...proposal.problems.map((message) => ({ message: `the proposed definition would not be valid: ${message}`, fix: validateFix })),
  ];
  return { command: 'improve propose', exitCode: problems.length > 0 ? 1 : 0, data, problems };
}

export function formatImprove(data: ImproveData): string {
  const { proposal } = data;
  const lines = [`Improvement proposal for the last ${data.window.days} days (a report: nothing was changed)`, `Failed or held runs read: ${data.runsRead}, from ${data.database}`, ...data.notes.map((note) => `  note: ${note}`), ''];
  if (proposal.repeated.length === 0) lines.push(`No cause repeated on ${MIN_REPEATS} or more tickets.`);
  else lines.push(`Causes that repeated on ${MIN_REPEATS} or more tickets:`);
  for (const group of proposal.repeated) {
    const change = proposal.changes.find((item) => item.cause === group.code);
    const outside = proposal.localAdvice.find((item) => item.cause === group.code);
    lines.push(`  ${group.code} on ${group.tickets} tickets. What it means: ${group.meaning}`);
    lines.push(...group.runs.map((run) => `    evidence: job ${run.jobId}, ticket ${run.ticket}, ${run.state} at ${run.at}${run.branch === undefined ? '' : `, kept on ${run.branch}`}`));
    lines.push(change === undefined ? `    proposed change: none; ${outside === undefined ? 'this cause needs a person to decide (see "What it means")' : `the setting is outside factory.json. ${outside.advice}`}` : `    proposed change: ${change.label} (${change.field}) from ${change.from} to ${change.to}, that is ${change.plain}. ${change.why}`);
  }
  if (proposal.rare.length > 0) lines.push(`Seen on fewer than ${MIN_REPEATS} tickets (not acted on): ${proposal.rare.map((item) => `${item.code} (${item.tickets})`).join(', ')}`);
  if (proposal.lessons.length > 0) {
    lines.push('Lessons whose runs were held more often than helped (lessons are not in factory.json; read or reset them in the lesson store):');
    lines.push(...proposal.lessons.map((lesson) => `  lesson ${lesson.id} (${lesson.category}): ${lesson.status}, helped ${lesson.helped}, missed ${lesson.missed}`));
  }
  if (proposal.changes.length > 0) lines.push(data.definitionFile === undefined ? 'No factory.json was found, so the change is shown against the defaults; set FACTORY_DEFINITION to the definition file.' : `To apply it, change ${data.definitionFile} by pull request, then check it with: ${CLI} definition validate --file '${data.definitionFile}'`);
  return lines.join('\n');
}
