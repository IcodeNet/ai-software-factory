import fs from 'node:fs';
import { contextEnv, readEnvFile, removeLine, upsertLine, writeFileAtomic } from '../env-file';
import { secretFix, secretWhere } from '../fixes';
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
function shownValueSentBack(key: string, value: string, candidates: readonly Candidate[]): { action: 'keep'; shellInUse: boolean } | { action: 'refuse'; source: HiddenSource } | undefined {
  const masked = candidates.flatMap((candidate) => {
    if (candidate.raw === undefined) return [];
    const shown = maskUrlCredentials(candidate.raw, key);
    return shown === candidate.raw ? [] : [{ shown, source: candidate.source }];
  });
  // Checked before an exact match: a shell value that is itself a shown value (`https://***@h`) must not let the mask be written over the file's hidden parts.
  // Each candidate's shown form counts, a stable one too, so the shell's own `https://***@shell.example` sent back changes nothing.
  const shownMatch = value.includes(MASKED_USERINFO) ? candidates.find((candidate) => candidate.raw !== undefined && maskUrlCredentials(candidate.raw, key) === value) : undefined;
  // The value in use is checked first, so a match on a later candidate means the value sent is only the file line's shown form.
  if (shownMatch !== undefined) return { action: 'keep', shellInUse: shownMatch !== candidates[0] && candidates[0]?.source === 'shell' };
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

/** The clause both a plain write and a refusal add while the shell outranks the settings file. */
export const shellInUseClause = (key: string): string => `the value set in the shell is the one in use until you run \`unset ${key}\` in that shell`;

function hiddenFix(key: string, source: HiddenSource, shellInUse: boolean): string {
  if (source === 'shell') return `the value in use is set in the shell; change it there, or run \`unset ${key}\` first and then type the whole value`;
  if (source === 'definition') return `the value in use comes from the factory definition (the FACTORY_DEFINITION file); change it there, or type the whole value, including the hidden parts`;
  return `type the whole value, including the hidden parts, or leave ${key} as it is${shellInUse ? `; ${shellInUseClause(key)}` : ''}`;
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
    if (sentBack?.action === 'keep') return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value, changed: false, refused: false, ...(sentBack.shellInUse ? { shellInUse: true } : {}) }, problems: [] };
    if (sentBack?.action === 'refuse') {
      return {
        command: 'config set',
        exitCode: 1,
        data: { path: context.envFile, key, changed: false, refused: true },
        problems: [{ key, message: `${key} still holds ***, which marks the hidden parts of its current value (a user name and password, a query after ? or a fragment after #)`, fix: hiddenFix(key, sentBack.source, candidates[0]?.source === 'shell') }],
      };
    }
  }
  const problem = checkNonSecretPair(key, value);
  if (problem !== undefined) return { command: 'config set', exitCode: 1, data: { path: context.envFile, key, changed: false, refused: true }, problems: [problem] };
  const current = readEnvFile(context.envFile);
  if (current.error !== undefined) return { command: 'config set', exitCode: 1, data: { path: context.envFile, key, changed: false, refused: true }, problems: [{ message: `cannot read ${context.envFile} (${current.error})`, fix: `ls -l ${context.envFile}` }] };
  const stored = current.values[key];
  const text = current.exists ? fs.readFileSync(context.envFile, 'utf8') : '';
  writeFileAtomic(context.envFile, upsertLine(text, key, value));
  // Even an empty shell value outranks the file, so the line just written has no effect while the shell sets another.
  const shell = context.env[key];
  const shellInUse = shell !== undefined && shell !== value;
  return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value: maskUrlCredentials(value, key), changed: stored !== value, refused: false, ...(shellInUse ? { shellInUse: true } : {}) }, problems: [] };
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
