import fs from 'node:fs';
import { readEnvFile, removeLine, upsertLine, writeFileAtomic } from '../env-file';
import { secretFix, secretWhere } from '../fixes';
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
}

function refuseSecret(command: string, path: string, key: string): CommandResult<ConfigSetData> {
  return { command, exitCode: 1, data: { path, key, changed: false, refused: true }, problems: [{ key, message: secretWhere(key), fix: secretFix(key) }] };
}

export function configSet(context: CliContext, pair: string): CommandResult<ConfigSetData> {
  const { key, value } = splitPair(pair);
  const isSecret = findSetting(key)?.secret === true || looksSecretByName(key);
  if (!isSecret) {
    // The shown value of an odd stored form may not pass the checks below (stored `u:p@@host` shows as `***@host`),
    // so an untouched save is answered before them and keeps the stored value.
    const before = readEnvFile(context.envFile);
    const storedValue = before.error === undefined ? before.values[key] : undefined;
    if (storedValue !== undefined && value !== storedValue && value === maskUrlCredentials(storedValue)) {
      return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value, changed: false, refused: false }, problems: [] };
    }
  }
  const problem = checkNonSecretPair(key, value);
  if (problem !== undefined) return { command: 'config set', exitCode: 1, data: { path: context.envFile, key, changed: false, refused: true }, problems: [problem] };
  const current = readEnvFile(context.envFile);
  if (current.error !== undefined) return { command: 'config set', exitCode: 1, data: { path: context.envFile, key, changed: false, refused: true }, problems: [{ message: `cannot read ${context.envFile} (${current.error})`, fix: `ls -l ${context.envFile}` }] };
  const stored = current.values[key];
  const storedShown = stored === undefined ? undefined : maskUrlCredentials(stored);
  // The settings page and `config show` show a user name and password as `***`. Sending that shown value back must
  // not overwrite the stored credentials with the mask: the same shown value keeps the stored one, and any other value
  // that still holds the mask is refused so the person types the whole address.
  if (stored !== undefined && storedShown !== stored && value !== stored) {
    if (value === storedShown) return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value: storedShown, changed: false, refused: false }, problems: [] };
    if (value.includes('***@')) {
      return {
        command: 'config set',
        exitCode: 1,
        data: { path: context.envFile, key, changed: false, refused: true },
        problems: [{ key, message: `${key} still holds *** where the stored user name and password are hidden`, fix: `type the whole address, including the user name and password, or leave ${key} as it is` }],
      };
    }
  }
  const text = current.exists ? fs.readFileSync(context.envFile, 'utf8') : '';
  writeFileAtomic(context.envFile, upsertLine(text, key, value));
  return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value: maskUrlCredentials(value), changed: stored !== value, refused: false }, problems: [] };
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
