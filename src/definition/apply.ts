import path from 'node:path';
import { loadDefinition } from './load';
import { definitionToSettings } from './to-settings';

type Env = Record<string, string | undefined>;

export interface DefinitionMerge {
  env: Env;
  /** Keys whose value now comes from the definition (HOOKS_ENABLED counts when the definition adds to it). */
  applied: string[];
  /** Keys the definition names but the shell or `.env` already set, so theirs is kept. */
  overridden: string[];
}

export type DefinitionLayer =
  | { state: 'off'; env: Env }
  | { state: 'invalid'; file: string; problems: string[]; env: Env }
  | ({ state: 'loaded'; file: string; name: string } & DefinitionMerge);

/** Blank means unset, as for optionalText in env.ts, so a blank `.env` line copied from `.env.example` lets the definition fill it. */
const isSet = (value: string | undefined): value is string => value !== undefined && value.trim() !== '';

const items = (value: string | undefined): string[] => (value ?? '').split(',').map((item) => item.trim()).filter((item) => item.length > 0);

/**
 * The definition is the lowest layer above code defaults: a non-blank shell or `.env` value always wins. HOOKS_ENABLED
 * is the union of both lists (ADR 0126), so a `.env` line cannot silently drop the hook `limits.protectedPaths` needs.
 */
export function mergeDefinitionSettings(env: Env, settings: Record<string, string>): DefinitionMerge {
  const merged: Env = { ...env };
  const applied: string[] = [];
  const overridden: string[] = [];
  for (const [key, value] of Object.entries(settings)) {
    const current = env[key];
    if (key === 'HOOKS_ENABLED') {
      merged[key] = [...new Set([...items(current), ...items(value)])].join(',');
      applied.push(key);
    } else if (isSet(current)) {
      overridden.push(key);
    } else {
      merged[key] = value;
      applied.push(key);
    }
  }
  return { env: merged, applied, overridden };
}

/** Reads FACTORY_DEFINITION (relative to cwd) and layers it under env. Off returns env itself, so nothing changes. */
export function layerDefinition(env: Env, cwd: string): DefinitionLayer {
  const setting = env.FACTORY_DEFINITION;
  if (!isSet(setting)) return { state: 'off', env };
  const file = path.resolve(cwd, setting.trim());
  const loaded = loadDefinition(file);
  if (!loaded.ok) return { state: 'invalid', file, problems: loaded.problems.map((problem) => `FACTORY_DEFINITION: ${problem}`), env };
  return { state: 'loaded', file, name: loaded.definition.name, ...mergeDefinitionSettings(env, definitionToSettings(loaded.definition)) };
}
