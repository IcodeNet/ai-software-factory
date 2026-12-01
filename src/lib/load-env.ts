import { config } from 'dotenv';
import { resolveEnvFilePath, retiredEnvFile } from '../cli/env-file';

/**
 * Fills process.env for the gateway from the one settings file (`.env`, or FACTORY_ENV_FILE). A variable already in
 * the shell is never replaced. Returns a left-over `factory.env`, which is not read, so the caller can warn about it.
 */
export function loadEnvFiles(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): { retired?: { path: string; fix: string } } {
  const file = resolveEnvFilePath(undefined, env, cwd);
  config({ path: file, processEnv: env, quiet: true });
  const retired = retiredEnvFile(file, cwd);
  return retired === undefined ? {} : { retired };
}
