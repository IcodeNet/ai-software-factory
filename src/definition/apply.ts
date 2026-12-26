import path from 'node:path';
import { FILE_NOT_FOUND, loadDefinition } from './load';
import { planStageFrom, type PlanStageSettings } from './plan-section';
import type { FactoryDefinition } from './schema';
import { definitionToSettings } from './to-settings';

type Env = Record<string, string | undefined>;

export interface DefinitionMerge {
  env: Env;
  /** Keys whose value now comes from the definition; HOOKS_ENABLED counts only when the definition adds a hook to it. */
  applied: string[];
  /** Keys the definition names but the shell or `.env` already set, so theirs is kept. */
  overridden: string[];
}

/** `keys` is every setting the definition names, whether it or the shell and `.env` win it. */
export type DefinitionLayer =
  | { state: 'off'; env: Env }
  | { state: 'invalid'; file: string; missing: boolean; problems: string[]; env: Env }
  | ({ state: 'loaded'; file: string; name: string; description?: string; keys: string[]; /** Set only when the plan stage is switched on. */ plan?: PlanStageSettings; /** The parsed file and the hash of the bytes read, for the instruction-load record (ADR 0147). */ definition: FactoryDefinition; sha256: string } & DefinitionMerge);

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
      const local = items(current);
      const union = [...new Set([...local, ...items(value)])];
      merged[key] = union.join(',');
      if (union.length > new Set(local).size) applied.push(key);
    } else if (isSet(current)) {
      overridden.push(key);
    } else {
      merged[key] = value;
      applied.push(key);
    }
  }
  return { env: merged, applied, overridden };
}

/**
 * Reads FACTORY_DEFINITION, a relative path taken from cwd (the folder the command starts in), and layers it under env.
 * Off returns env itself, so nothing changes. Problems carry the absolute path, which is a file name and not a secret.
 */
export function layerDefinition(env: Env, cwd: string): DefinitionLayer {
  const setting = env.FACTORY_DEFINITION;
  if (!isSet(setting)) return { state: 'off', env };
  const file = path.resolve(cwd, setting.trim());
  const loaded = loadDefinition(file);
  if (!loaded.ok) return { state: 'invalid', file, missing: loaded.problems[0] === FILE_NOT_FOUND, problems: loaded.problems.map((problem) => `FACTORY_DEFINITION (${file}): ${problem}`), env };
  const { name, description } = loaded.definition;
  const settings = definitionToSettings(loaded.definition);
  const plan = planStageFrom(loaded.definition);
  return { state: 'loaded', file, name, ...(description === undefined ? {} : { description }), ...(plan === undefined ? {} : { plan }), keys: Object.keys(settings), definition: loaded.definition, sha256: loaded.sha256, ...mergeDefinitionSettings(env, settings) };
}
