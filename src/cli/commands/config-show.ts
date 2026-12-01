import { readEnvFile } from '../env-file';
import { listSettings, maskUrlCredentials } from '../settings';
import type { CliContext, CommandResult, Problem } from '../types';

export type ValueSource = 'shell' | 'file' | 'default';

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

function sourceOf(name: string, shell: NodeJS.ProcessEnv, file: Record<string, string>): ValueSource {
  if (shell[name] !== undefined) return 'shell';
  if (file[name] !== undefined) return 'file';
  return 'default';
}

export function configShow(context: CliContext): CommandResult<ConfigShowData> {
  const file = readEnvFile(context.envFile);
  const fileValues = file.values;
  const merged = { ...fileValues, ...context.env };
  const settings = listSettings().map((setting): ShownSetting => {
    const raw = merged[setting.name];
    const source = sourceOf(setting.name, context.env, fileValues);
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
  const problems: Problem[] = file.error === undefined ? [] : [{ message: `cannot read ${file.path} (${file.error})`, fix: `ls -l ${file.path}` }];
  return { command: 'config show', exitCode: problems.length > 0 ? 1 : 0, data: { envFile: { path: file.path, exists: file.exists }, settings }, problems };
}
