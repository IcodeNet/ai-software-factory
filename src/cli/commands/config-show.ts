import path from 'node:path';
import { BUILT_IN_HOOK_IDS } from '../../config/env';
import { effectiveEnv, readEnvFile, resolveEnvFilePath, type EnvFile } from '../env-file';
import { layerDefinition, type DefinitionLayer } from '../../definition/apply';
import { definitionFindings } from '../definition-findings';
import { listSettings, maskUrlCredentials } from '../settings';
import { shellQuote, setFix, unsetFix } from '../fixes';
import type { CliContext, CommandResult, Problem } from '../types';

export type ValueSource = 'shell' | 'file' | 'definition' | `${'shell' | 'file'}+definition` | 'default';

export interface ShownSetting {
  name: string;
  group: string;
  required: boolean;
  requiredWhen?: string;
  secret: boolean;
  /** For a secret this is only `set` or `not set`. Otherwise the value, or `(default)`. */
  value: string;
  source: ValueSource;
  default?: string;
  /** Only on HOOKS_ENABLED, and only when it lists a hook the factory does not know: those names, then the known ones. */
  unknown?: string[];
  allowed?: string[];
}

export interface ConfigShowData {
  envFile: { path: string; exists: boolean };
  settings: ShownSetting[];
}

/** Blank and `none` mean unset for secrets in env.ts, so they are reported the same way here. */
function isSecretSet(raw: string | undefined): boolean {
  return raw !== undefined && raw.trim() !== '' && raw.trim() !== 'none';
}

/** HOOKS_ENABLED is the only key the definition adds to a set local value: it is the union of both lists. */
function sourceOf(name: string, shell: NodeJS.ProcessEnv, file: Record<string, string>, fromDefinition: ReadonlySet<string>): ValueSource {
  const local = shell[name] !== undefined ? 'shell' : file[name] !== undefined ? 'file' : 'default';
  if (!fromDefinition.has(name)) return local;
  const localSet = (shell[name] ?? file[name] ?? '').trim() !== '';
  return localSet && local !== 'default' ? `${local}+definition` : 'definition';
}

/**
 * The same merge the gateway runs, plus where each value came from; `config show` and the console both read it.
 * `shellSets` is separate from the source: a variable the shell exports empty shows as `definition` or `default`, yet it
 * still hides the settings file, because a shell variable is never replaced.
 */
export function settingSources(context: CliContext): { file: EnvFile; layer: DefinitionLayer; sourceFor: (name: string) => ValueSource; shellSets: (name: string) => boolean } {
  const file = readEnvFile(context.envFile);
  const layer = layerDefinition(effectiveEnv(file, context.env), context.cwd);
  const fromDefinition = new Set(layer.state === 'loaded' ? layer.applied : []);
  return { file, layer, sourceFor: (name) => sourceOf(name, context.env, file.values, fromDefinition), shellSets: (name) => context.env[name] !== undefined };
}

/** Only where the empty shell variable hides something: a settings file line, or a value the definition fills. */
function emptyShellNotes(context: CliContext, file: EnvFile, sourceFor: (name: string) => ValueSource): Problem[] {
  const fileName = path.basename(file.path);
  return listSettings().flatMap(({ name, secret }): Problem[] => {
    const shellValue = context.env[name];
    if (shellValue === undefined || shellValue.trim() !== '') return [];
    const fromDefinition = sourceFor(name) === 'definition';
    if (!fromDefinition && (file.values[name] ?? '').trim() === '') return [];
    const result = fromDefinition ? 'the factory definition file fills it' : secret ? 'it counts as not set' : 'the built-in default applies';
    const setClause = secret ? '' : '; npm run factory -- config set has no effect on it while the shell sets it';
    const gateway = '; a gateway already started from that shell keeps the empty value until it is restarted';
    return [{ key: name, message: `${name} is set to an empty value in the shell, so any ${name} line in the settings file (${fileName}) is ignored and ${result}${setClause}${gateway}`, fix: `unset ${name}   # lets the settings file (${fileName}) or the factory definition decide` }];
  });
}

const KNOWN_HOOKS: readonly string[] = BUILT_IN_HOOK_IDS;

const listItems = (value: string | undefined): string[] => (value ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0);

/** A name that differs from a known hook only in case is that hook; startup still rejects it, so only the Fix uses this. */
const knownSpelling = (id: string): string | undefined => KNOWN_HOOKS.find((known) => known.toLowerCase() === id.toLowerCase());

/** Hooks in the value in use that env.ts would reject; the definition only adds known ones, so they come from the shell or the file. */
function unknownHooks(merged: Record<string, string | undefined>): string[] {
  return [...new Set(listItems(merged.HOOKS_ENABLED).filter((id) => !KNOWN_HOOKS.includes(id)))];
}

/**
 * The gateway refuses to start on an unknown hook, so `config show` says so next to the row. The Fix keeps the known
 * hooks of the local value, written in the right case, and names the settings file only when `--file` chose one the
 * plain command would not read.
 */
function unknownHookNotes(context: CliContext, file: EnvFile, merged: Record<string, string | undefined>, source: ValueSource): Problem[] {
  const unknown = unknownHooks(merged);
  if (unknown.length === 0) return [];
  const fileName = path.basename(file.path);
  const fromShell = source === 'shell' || source === 'shell+definition';
  const where = fromShell ? 'the shell' : `the settings file, ${fileName}`;
  const withDefinition = source.endsWith('+definition') ? ", together with the factory definition's hooks" : '';
  const local = listItems(fromShell ? context.env.HOOKS_ENABLED : file.values.HOOKS_ENABLED);
  const kept = [...new Set(local.map(knownSpelling).filter((id) => id !== undefined))].join(',');
  const recased = unknown.flatMap((id) => { const known = knownSpelling(id); return known === undefined ? [] : [`${id} is written ${known}`]; });
  const caseClause = recased.length === 0 ? '' : ` Hook names must match in case, so ${recased.join(', ')}.`;
  const fileFlag = file.path === resolveEnvFilePath(undefined, context.env, context.cwd) ? '' : ` --file ${shellQuote(file.path)}`;
  const fix = fromShell
    ? kept === '' ? `unset HOOKS_ENABLED   # in this shell; lets the settings file (${fileName}) or the factory definition decide` : `export HOOKS_ENABLED=${kept}   # in this shell; keeps only the known hooks${recased.length === 0 ? '' : ', in the right case'}`
    : `${kept === '' ? unsetFix('HOOKS_ENABLED') : setFix('HOOKS_ENABLED', kept)}${fileFlag}`;
  const hooks = unknown.length === 1 ? 'a hook' : 'hooks';
  const message = `HOOKS_ENABLED (set in ${where}${withDefinition}) lists ${hooks} the factory does not know: ${unknown.join(', ')}. The known hooks are: ${KNOWN_HOOKS.join(', ')}.${caseClause} The gateway refuses to start until it is fixed, and npm run factory -- config check fails`;
  return [{ key: 'HOOKS_ENABLED', message, fix }];
}

export function configShow(context: CliContext): CommandResult<ConfigShowData> {
  const { file, layer, sourceFor } = settingSources(context);
  const merged = layer.env;
  const unknown = unknownHooks(merged);
  const settings = listSettings().map((setting): ShownSetting => {
    const raw = merged[setting.name];
    const source = sourceFor(setting.name);
    const hasValue = raw !== undefined && raw.trim() !== '';
    const plainValue = hasValue ? maskUrlCredentials(raw, setting.name) : '(default)';
    return {
      name: setting.name,
      group: setting.group,
      required: setting.required,
      ...(setting.requiredWhen === undefined ? {} : { requiredWhen: setting.requiredWhen }),
      secret: setting.secret,
      value: setting.secret ? (isSecretSet(raw) ? 'set' : 'not set') : plainValue,
      source: hasValue ? source : 'default',
      ...(setting.default === undefined ? {} : { default: setting.default }),
      ...(setting.name === 'HOOKS_ENABLED' && unknown.length > 0 ? { unknown, allowed: [...KNOWN_HOOKS] } : {}),
    };
  });
  const definition = definitionFindings(layer, context.env);
  const problems: Problem[] = [...(file.error === undefined ? [] : [{ message: `cannot read ${file.path} (${file.error})`, fix: `ls -l ${shellQuote(file.path)}` }]), ...definition.problems];
  return { command: 'config show', exitCode: problems.length > 0 ? 1 : 0, data: { envFile: { path: file.path, exists: file.exists }, settings }, problems, notes: [...definition.notes, ...emptyShellNotes(context, file, sourceFor), ...unknownHookNotes(context, file, merged, sourceFor('HOOKS_ENABLED'))] };
}
