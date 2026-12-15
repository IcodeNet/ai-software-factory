import { effectiveEnv, readEnvFile, type EnvFile } from '../env-file';
import { layerDefinition, type DefinitionLayer } from '../../definition/apply';
import { definitionFindings } from '../definition-findings';
import { listSettings, maskUrlCredentials } from '../settings';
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

/** The same merge the gateway runs, plus where each value came from; `config show` and the console both read it. */
export function settingSources(context: CliContext): { file: EnvFile; layer: DefinitionLayer; sourceFor: (name: string) => ValueSource } {
  const file = readEnvFile(context.envFile);
  const layer = layerDefinition(effectiveEnv(file, context.env), context.cwd);
  const fromDefinition = new Set(layer.state === 'loaded' ? layer.applied : []);
  return { file, layer, sourceFor: (name) => sourceOf(name, context.env, file.values, fromDefinition) };
}

export function configShow(context: CliContext): CommandResult<ConfigShowData> {
  const { file, layer, sourceFor } = settingSources(context);
  const merged = layer.env;
  const settings = listSettings().map((setting): ShownSetting => {
    const raw = merged[setting.name];
    const source = sourceFor(setting.name);
    const hasValue = raw !== undefined && raw.trim() !== '';
    const plainValue = hasValue ? maskUrlCredentials(raw) : '(default)';
    return {
      name: setting.name,
      group: setting.group,
      required: setting.required,
      ...(setting.requiredWhen === undefined ? {} : { requiredWhen: setting.requiredWhen }),
      secret: setting.secret,
      value: setting.secret ? (isSecretSet(raw) ? 'set' : 'not set') : plainValue,
      source: hasValue ? source : 'default',
      ...(setting.default === undefined ? {} : { default: setting.default }),
    };
  });
  const definition = definitionFindings(layer, context.env);
  const problems: Problem[] = [...(file.error === undefined ? [] : [{ message: `cannot read ${file.path} (${file.error})`, fix: `ls -l ${file.path}` }]), ...definition.problems];
  return { command: 'config show', exitCode: problems.length > 0 ? 1 : 0, data: { envFile: { path: file.path, exists: file.exists }, settings }, problems, notes: definition.notes };
}
