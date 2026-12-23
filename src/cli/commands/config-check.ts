import { definitionFindings } from '../definition-findings';
import { readableByOthers, readEnvFile, retiredEnvFile, settingsLayers } from '../env-file';
import { exampleFor, secretFix, setFix, shellQuote } from '../fixes';
import { configIssues, findSetting, listSettings, looksSecretByName } from '../settings';
import type { CliContext, CommandResult, Problem } from '../types';

export interface ConfigCheckData {
  envFile: { path: string; exists: boolean };
  valid: boolean;
  /** False when FACTORY_DEFINITION names a file that cannot be used; the other settings are then checked without it. */
  definitionValid: boolean;
  checked: number;
}

/** Cross-field issues carry no `NAME:` prefix, so the first setting named in the text is taken. */
/**
 * The setting an issue is about. A rule like "X is required when Y=z" names the missing setting first, so the first
 * setting named in the text wins; the text before a colon is tried first because most issues start `KEY: reason`.
 */
function keyOf(issue: string): string | undefined {
  const prefix = issue.slice(0, issue.indexOf(':')).split('.')[0] ?? '';
  if (findSetting(prefix) !== undefined) return prefix;
  const named = listSettings()
    .map((setting) => ({ name: setting.name, at: issue.search(new RegExp(`\\b${setting.name}\\b`)) }))
    .filter((hit) => hit.at >= 0)
    .sort((a, b) => a.at - b.at || b.name.length - a.name.length);
  return named[0]?.name;
}

/**
 * Rules whose message names a setting that is not the one to change. The key is the setting that is missing, and the
 * fix names the one command that satisfies the rule without undoing what the person chose.
 */
const RULE_FIXES: ReadonlyArray<{ match: RegExp; key: string; fix: string }> = [
  { match: /^PERSONAS_PROJECT_DIR needs PERSONAS_DIR/, key: 'PERSONAS_DIR', fix: 'npm run factory -- config set PERSONAS_DIR=./personas' },
  { match: /^REVIEW_PANEL needs REVIEWER_ADAPTER=persona-agent/, key: 'REVIEWER_ADAPTER', fix: 'npm run factory -- config set REVIEWER_ADAPTER=persona-agent   # also needs PERSONAS_DIR=./personas' },
  { match: /^REVIEWER_ADAPTER=persona-agent needs PERSONAS_DIR/, key: 'PERSONAS_DIR', fix: 'npm run factory -- config set PERSONAS_DIR=./personas' },
  { match: /^PR_TEMPLATE needs PR_TEMPLATES_DIR/, key: 'PR_TEMPLATES_DIR', fix: 'npm run factory -- config set PR_TEMPLATES_DIR=./pr-templates' },
];

function fixFor(key: string | undefined): string {
  if (key === undefined) return 'npm run factory -- config schema --json   # read the rule, then set the named settings';
  const setting = findSetting(key);
  if (setting === undefined) return 'npm run factory -- config schema --json';
  if (setting.secret) return secretFix(key);
  return setFix(key, exampleFor(setting.type, setting.allowed, key));
}

/** Names the CLI itself reads from the settings file that are not gateway settings. */
const CLI_NAMES = new Set(['FACTORY_ENV_FILE', 'GATEWAY_URL']);

/** Secrets may live in the settings file (Decision 44), so only names nothing reads are reported. */
function fileProblems(values: Record<string, string>, file: string): Problem[] {
  const problems: Problem[] = [];
  for (const key of Object.keys(values)) {
    if (findSetting(key) === undefined && !looksSecretByName(key) && !CLI_NAMES.has(key)) problems.push({ key, message: `${key} in ${file} is not a setting the gateway reads`, fix: `npm run factory -- config unset ${key}` });
  }
  return problems;
}

/** The file may hold secrets, so it must be private, and a left-over factory.env is never read. */
export function placeProblems(envFile: string, cwd: string): Problem[] {
  const problems: Problem[] = [];
  if (readableByOthers(envFile)) problems.push({ message: `${envFile} can be read by other users on this machine, and it may hold secrets`, fix: `chmod 600 ${shellQuote(envFile)}` });
  const retired = retiredEnvFile(envFile, cwd);
  if (retired !== undefined) problems.push({ message: `${retired.path} is no longer read: the factory uses one settings file, ${envFile}`, fix: retired.fix });
  return problems;
}

/** Validates what the gateway would see: the env file with shell variables on top, through loadConfig. */
export function configCheck(context: CliContext): CommandResult<ConfigCheckData> {
  const file = readEnvFile(context.envFile);
  const problems: Problem[] = [];
  if (file.error !== undefined) problems.push({ message: `cannot read ${file.path} (${file.error})`, fix: `ls -l ${shellQuote(file.path)}` });
  problems.push(...fileProblems(file.values, file.path), ...placeProblems(file.path, context.cwd));
  const layer = settingsLayers(context.envFile, context.env, context.cwd);
  const definition = definitionFindings(layer, context.env);
  problems.push(...definition.problems);
  const issues = configIssues(layer.env);
  for (const issue of issues) {
    const rule = RULE_FIXES.find((candidate) => candidate.match.test(issue));
    const key = rule?.key ?? keyOf(issue);
    problems.push({ ...(key === undefined ? {} : { key }), message: issue, fix: rule?.fix ?? fixFor(key) });
  }
  return {
    command: 'config check',
    exitCode: problems.length > 0 ? 1 : 0,
    data: { envFile: { path: file.path, exists: file.exists }, valid: issues.length === 0 && definition.problems.length === 0, definitionValid: definition.problems.length === 0, checked: listSettings().length },
    problems,
    notes: definition.notes,
  };
}
