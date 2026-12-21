import fs from 'node:fs';
import { contextEnv, readEnvFile, removeLine, upsertLine, writeFileAtomic } from '../env-file';
import { secretFix, secretWhere } from '../fixes';
import { MASKED_USERINFO } from '../../mcp/safe-text';
import { findSetting, looksSecretByName, MASKED_FRAGMENT, MASKED_QUERY, maskUrlCredentials } from '../settings';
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

/** The marks {@link maskUrlCredentials} puts where it hides part of a value. */
const MASKS = [`${MASKED_USERINFO}@`, MASKED_QUERY, MASKED_FRAGMENT] as const;

/**
 * What to do with a value that may be a shown (masked) value sent back. `config show` and the Setup page show the
 * value in use, which may come from the shell or the factory definition rather than the settings file, so the stored
 * line and the value in use are both checked. The same shown value changes nothing; any other value that still holds
 * a mark the shown value holds is refused, so the mask is never written over the hidden parts.
 */
function shownValueSentBack(value: string, current: readonly (string | undefined)[]): 'keep' | 'refuse' | undefined {
  if (current.includes(value)) return undefined;
  const masked = current.flatMap((raw) => {
    if (raw === undefined) return [];
    const shown = maskUrlCredentials(raw);
    return shown === raw ? [] : [shown];
  });
  if (masked.includes(value)) return 'keep';
  return masked.some((shown) => MASKS.some((mark) => shown.includes(mark) && value.includes(mark))) ? 'refuse' : undefined;
}

export function configSet(context: CliContext, pair: string): CommandResult<ConfigSetData> {
  const { key, value } = splitPair(pair);
  const isSecret = findSetting(key)?.secret === true || looksSecretByName(key);
  if (!isSecret) {
    // Answered before the checks below: the shown value of an odd stored form may not pass them (stored `u:p@@host`
    // shows as `***@host`), and a refusal says more than a format error.
    const before = readEnvFile(context.envFile);
    const storedValue = before.error === undefined ? before.values[key] : undefined;
    const sentBack = shownValueSentBack(value, [storedValue, contextEnv(context)[key]]);
    if (sentBack === 'keep') return { command: 'config set', exitCode: 0, data: { path: context.envFile, key, value, changed: false, refused: false }, problems: [] };
    if (sentBack === 'refuse') {
      return {
        command: 'config set',
        exitCode: 1,
        data: { path: context.envFile, key, changed: false, refused: true },
        problems: [{ key, message: `${key} still holds ***, which marks the hidden parts of its current value (a user name and password, a query after ? or a fragment after #)`, fix: `type the whole value, including the hidden parts, or leave ${key} as it is` }],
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
