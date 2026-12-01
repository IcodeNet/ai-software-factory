import { plainReason } from '../plain-reason';
import fs from 'node:fs';
import { formatValue, writeFileAtomic } from '../env-file';
import { exampleFor, secretFix, secretWhere, setFix } from '../fixes';
import { findSetting, listSettings, looksSecretByName, suggestNames, validateValue } from '../settings';
import { UsageError, type CliContext, type CommandResult, type Problem } from '../types';

export interface ConfigInitInput {
  /** KEY=VALUE pairs from `--set` and the shortcut flags, in the order given. */
  pairs: string[];
  force: boolean;
}

export interface ConfigInitData {
  path: string;
  written: string[];
  secretPlaceholders: string[];
  overwrote: boolean;
}

export function splitPair(pair: string): { key: string; value: string } {
  const index = pair.indexOf('=');
  if (index <= 0) throw new UsageError(`expected KEY=VALUE, got "${pair.split('=')[0] ?? ''}"`, 'npm run factory -- config set PORT=3000');
  return { key: pair.slice(0, index).trim(), value: pair.slice(index + 1) };
}

/** Refuses secrets and bad values with the same rules as `config set`, so init and set cannot disagree. */
export function checkNonSecretPair(key: string, value: string): Problem | undefined {
  const setting = findSetting(key);
  if (setting?.secret === true || looksSecretByName(key)) return { key, message: secretWhere(key), fix: secretFix(key) };
  if (setting === undefined) {
    const close = suggestNames(key);
    const hint = close.length > 0 ? `; did you mean ${close.join(', ')}?` : '';
    return { key, message: `${key} is not a setting the gateway reads${hint}`, fix: 'npm run factory -- config schema --json' };
  }
  if (value.includes("'") && /[#\s"]/.test(value)) return { key, message: `${key}: a value with both a quote and a space or # cannot be stored`, fix: `npm run factory -- config set ${key}=<simpler value>` };
  if (/^<[^<>]*>$/.test(value)) return { key, message: `${key}: ${value} is a hint, not a value. Replace it with a real value before you run the command.`, fix: `npm run factory -- config set ${key}=...   # type the real value in place of the dots; rules: npm run factory -- config schema --json` };
  const issue = validateValue(key, value);
  return issue === undefined ? undefined : { key, message: `${key} ${plainReason(issue)}`, fix: `${setFix(key, exampleFor(setting.type, setting.allowed, key))}   # all rules: npm run factory -- config schema --json` };
}

function render(values: Array<{ key: string; value: string }>): { text: string; placeholders: string[] } {
  const secrets = listSettings().filter((setting) => setting.secret);
  const lines = [
    '# Starter settings written by `factory config init`. Non-secret values only.',
    '# Change with: npm run factory -- config set KEY=VALUE   Check with: npm run factory -- config check',
    '',
    ...values.map(({ key, value }) => `${key}=${formatValue(value)}`),
    '',
    '# The factory never writes a secret here. Set each one in your shell, in your secret store, or add the line yourself (keep this file private: chmod 600).',
    ...secrets.map((setting) => `# ${setting.name}${setting.required ? ' (required)' : ''}: ${secretFix(setting.name)}`),
  ];
  return { text: `${lines.join('\n')}\n`, placeholders: secrets.map((setting) => setting.name) };
}

export function configInit(context: CliContext, input: ConfigInitInput): CommandResult<ConfigInitData> {
  const exists = fs.existsSync(context.envFile);
  const empty: ConfigInitData = { path: context.envFile, written: [], secretPlaceholders: [], overwrote: false };
  if (exists && !input.force) {
    return { command: 'config init', exitCode: 1, data: empty, problems: [{ message: `${context.envFile} already exists`, fix: 'npm run factory -- config set KEY=VALUE   # changes one setting and keeps the rest. Only if you want to start over: npm run factory -- config init --force   # the old file is kept as <file>.bak' }] };
  }
  const values = input.pairs.map(splitPair);
  const problems = values.map(({ key, value }) => checkNonSecretPair(key, value)).filter((problem): problem is Problem => problem !== undefined);
  if (problems.length > 0) return { command: 'config init', exitCode: 1, data: empty, problems };
  const { text, placeholders } = render(values);
  if (exists) fs.copyFileSync(context.envFile, `${context.envFile}.bak`);
  writeFileAtomic(context.envFile, text);
  return { command: 'config init', exitCode: 0, data: { path: context.envFile, written: values.map(({ key }) => key), secretPlaceholders: placeholders, overwrote: exists }, problems: [] };
}
