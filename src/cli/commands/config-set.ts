import fs from 'node:fs';
import { contextEnv, readEnvFile, removeLine, settingsLayers, upsertLine, writeFileAtomic } from '../env-file';
import { secretFix, secretWhere, shellQuote } from '../fixes';
import { MASKED_USERINFO } from '../../mcp/safe-text';
import { findSetting, looksSecretByName, maskUrlCredentials } from '../settings';
import type { CliContext, CommandResult } from '../types';
import { checkNonSecretPair, splitPair } from './config-init';

export interface ConfigSetData {
  path: string;
  key: string;
  /** Echoed back for non-secret keys only, with any URL credentials hidden. */
  value?: string;
  changed: boolean;
  refused: boolean;
  /** Set when the shell sets another value, which stays in use: the value sent is only the file line's shown form, or it is written to a file the shell outranks. */
  shellInUse?: boolean;
  /**
   * Set with shellInUse when the value in use is not the shell's alone, as `config show`'s FROM column gives it:
   * `definition` when the shell's value is blank and the factory definition fills the key, `default` when the shell's
   * value is blank and nothing fills it, and `shell+definition` when the definition adds its hooks to the shell's HOOKS_ENABLED.
   */
  inUseFrom?: 'definition' | 'default' | 'shell+definition';
  /** Set when nothing was written because the value sent is the shown form of a current value; `changed` alone cannot say so, as a write of the stored value is unchanged too. */
  kept?: boolean;
}

function refuseSecret(command: string, path: string, key: string): CommandResult<ConfigSetData> {
  return { command, exitCode: 1, data: { path, key, changed: false, refused: true }, problems: [{ key, message: secretWhere(key), fix: secretFix(key) }] };
}

/** Where a value that may be shown masked comes from; the Fix for a refusal depends on it. */
type HiddenSource = 'file' | 'shell' | 'definition';

interface Candidate {
  raw: string | undefined;
  source: HiddenSource;
}

/**
 * What to do with a value that may be a shown (masked) value sent back. `config show` and the Setup page show the
 * value in use, which may come from the shell or the factory definition rather than the settings file, so the stored
 * line and the value in use are both checked. The same shown value changes nothing. Any other value that still holds
 * `***` while a shown value holds one is refused, wherever the `***` stands: `***@`, `?***`, `#***` and the bare `***`
 * over the rest of a cut query all mark hidden text, so the mask is never written over the hidden parts.
 */
function shownValueSentBack(key: string, value: string, candidates: readonly Candidate[]): { action: 'keep'; fileLineOnly: boolean } | { action: 'refuse'; source: HiddenSource } | undefined {
  const masked = candidates.flatMap((candidate) => {
    if (candidate.raw === undefined) return [];
    const shown = maskUrlCredentials(candidate.raw, key);
    return shown === candidate.raw ? [] : [{ shown, source: candidate.source }];
  });
  // Checked before an exact match: a shell value that is itself a shown value (`https://***@h`) must not let the mask be written over the file's hidden parts.
  // Each candidate's shown form counts, a stable one too, so the shell's own `https://***@shell.example` sent back changes nothing.
  const shownMatch = value.includes(MASKED_USERINFO) ? candidates.find((candidate) => candidate.raw !== undefined && maskUrlCredentials(candidate.raw, key) === value) : undefined;
  // The value in use is checked first, so a match on a later candidate means the value sent is only the file line's shown form.
  if (shownMatch !== undefined) return { action: 'keep', fileLineOnly: shownMatch !== candidates[0] };
  if (!value.includes(MASKED_USERINFO) && candidates.some((candidate) => candidate.raw === value)) return undefined;
  const holder = masked.find((candidate) => candidate.shown.includes(MASKED_USERINFO));
  return holder !== undefined && value.includes(MASKED_USERINFO) ? { action: 'refuse', source: holder.source } : undefined;
}

/** The value in use first, since that is the one `config show` shows; then the settings file line. */
function candidatesFor(context: CliContext, key: string, stored: string | undefined): Candidate[] {
  const inUse = contextEnv(context)[key];
  const shell = context.env[key];
  const source: HiddenSource = shell !== undefined && shell.trim() !== '' && shell === inUse ? 'shell' : inUse === stored ? 'file' : 'definition';
  return [
    { raw: inUse, source },
    { raw: stored, source: 'file' },
  ];
}

/**
 * Where the value in use comes from while the shell hides the settings file line, worded like `config show`'s FROM
 * column: `shell`, `shell+definition` (HOOKS_ENABLED, where the definition adds its hooks to the shell's list),
 * `definition` (an empty shell value the definition fills) or `default` (an empty shell value nothing fills).
 */
type ShellOutrank = 'shell' | 'shell+definition' | 'definition' | 'default';

/**
 * Whether the shell hides the settings file line for this key. Even a blank shell value does (`effectiveEnv`); then
 * the factory definition fills the key when it names it, and otherwise the built-in default applies.
 */
function shellOutranks(context: CliContext, key: string): ShellOutrank | undefined {
  const shell = context.env[key];
  if (shell === undefined) return undefined;
  const layer = settingsLayers(context.envFile, context.env, context.cwd);
  const fromDefinition = layer.state === 'loaded' && layer.applied.includes(key);
  if (shell.trim() !== '') return fromDefinition ? 'shell+definition' : 'shell';
  return fromDefinition ? 'definition' : 'default';
}

const IN_USE_TEXT: Record<ShellOutrank, (key: string) => string> = {
  shell: () => 'the value set in the shell is the one in use',
  'shell+definition': () => "the value set in the shell, together with the factory definition's hooks, is the one in use",
  definition: (key) => `the shell sets ${key} to an empty value, so the factory definition's value is the one in use`,
  default: (key) => `the shell sets ${key} to an empty value, so the built-in default is the one in use`,
};

const inUseText = (key: string, from: ShellOutrank | undefined): string => IN_USE_TEXT[from ?? 'shell'](key);

/** The clause a plain write and a refusal add while the shell hides the settings file line. */
export const shellInUseClause = (key: string, from?: ShellOutrank): string => `${inUseText(key, from)} until you run \`unset ${key}\` in that shell`;

/** The clause for a shown value sent back that leaves the file alone while the shell hides its line. */
export const shellKeptClause = (key: string, from?: ShellOutrank): string => `the file is left as it is, and ${inUseText(key, from)}`;

function hiddenFix(key: string, source: HiddenSource, outrank: ShellOutrank | undefined): string {
  if (source === 'shell') return `the value in use is set in the shell; change it there, or run \`unset ${key}\` first and then type the whole value`;
  const fix = source === 'definition' ? 'the value in use comes from the factory definition (the FACTORY_DEFINITION file); change it there, or type the whole value, including the hidden parts' : `type the whole value, including the hidden parts, or leave ${key} as it is`;
  return outrank === undefined ? fix : `${fix}; ${shellInUseClause(key, outrank)}`;
}

function shellFields(outrank: ShellOutrank | undefined): Pick<ConfigSetData, 'shellInUse' | 'inUseFrom'> {
  if (outrank === undefined) return {};
  return outrank === 'shell' ? { shellInUse: true } : { shellInUse: true, inUseFrom: outrank };
}

export function configSet(context: CliContext, pair: string): CommandResult<ConfigSetData> {
  const { key, value } = splitPair(pair);
  const isSecret = findSetting(key)?.secret === true || looksSecretByName(key);
  if (!isSecret) {
    // Answered before the checks below: the shown value of an odd stored form may not pass them (stored `u:p@@host`
    // shows as `***@host`), and a refusal says more than a format error.
    const before = readEnvFile(context.envFile);
    const storedValue = before.error === undefined ? before.values[key] : undefined;
    const candidates = candidatesFor(context, key, storedValue);
    const sentBack = shownValueSentBack(key, value, candidates);
    if (sentBack?.action === 'keep') {
      const outrank = sentBack.fileLineOnly ? shellOutranks(context, key) : undefined;
      return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value, changed: false, refused: false, kept: true, ...shellFields(outrank) }, problems: [] };
    }
    if (sentBack?.action === 'refuse') {
      return {
        command: 'config set',
        exitCode: 1,
        data: { path: context.envFile, key, changed: false, refused: true },
        problems: [{ key, message: `${key} still holds ***, which marks the hidden parts of its current value (a user name and password, a query after ? or a fragment after #, or the path of an address that follows a query)`, fix: hiddenFix(key, sentBack.source, shellOutranks(context, key)) }],
      };
    }
  }
  const problem = checkNonSecretPair(key, value);
  if (problem !== undefined) return { command: 'config set', exitCode: 1, data: { path: context.envFile, key, changed: false, refused: true }, problems: [problem] };
  const current = readEnvFile(context.envFile);
  if (current.error !== undefined) return { command: 'config set', exitCode: 1, data: { path: context.envFile, key, changed: false, refused: true }, problems: [{ message: `cannot read ${context.envFile} (${current.error})`, fix: `ls -l ${shellQuote(context.envFile)}` }] };
  const stored = current.values[key];
  const text = current.exists ? fs.readFileSync(context.envFile, 'utf8') : '';
  writeFileAtomic(context.envFile, upsertLine(text, key, value));
  const outrank = context.env[key] === value ? undefined : shellOutranks(context, key);
  return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value: maskUrlCredentials(value, key), changed: stored !== value, refused: false, ...shellFields(outrank) }, problems: [] };
}

/** Unknown keys may be removed so a stale line can be cleaned up; secrets are refused like `set`. */
export function configUnset(context: CliContext, key: string): CommandResult<ConfigSetData> {
  const isSecret = findSetting(key)?.secret === true || looksSecretByName(key);
  if (isSecret) return refuseSecret('config unset', context.envFile, key);
  const current = readEnvFile(context.envFile);
  if (!current.exists) return { command: 'config unset', exitCode: 0, data: { path: context.envFile, key, changed: false, refused: false }, problems: [] };
  const { text, removed } = removeLine(fs.readFileSync(context.envFile, 'utf8'), key);
  if (removed) writeFileAtomic(context.envFile, text);
  return { command: 'config unset', exitCode: 0, data: { path: context.envFile, key, changed: removed, refused: false }, problems: [] };
}
