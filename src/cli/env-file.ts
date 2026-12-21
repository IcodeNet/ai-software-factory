import { parse } from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { layerDefinition, type DefinitionLayer } from '../definition/apply';

export const DEFAULT_ENV_FILE = '.env';

/** The second settings file older versions read; its lines now belong in `.env`. */
export const RETIRED_ENV_FILE = 'factory.env';

export interface EnvFile {
  path: string;
  exists: boolean;
  values: Record<string, string>;
  error?: string;
}

/** Order: --file (Node itself owns --env-file), then FACTORY_ENV_FILE, then ./.env, always made absolute against cwd. */
export function resolveEnvFilePath(flag: string | undefined, env: NodeJS.ProcessEnv, cwd: string): string {
  const chosen = flag ?? env.FACTORY_ENV_FILE ?? DEFAULT_ENV_FILE;
  return path.resolve(cwd, chosen);
}

/** A missing or unreadable file is recorded, not thrown, so `config show` and `help` still work. */
export function readEnvFile(file: string): EnvFile {
  if (!fs.existsSync(file)) return { path: file, exists: false, values: {} };
  try {
    return { path: file, exists: true, values: parse(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    const reason = error instanceof Error && 'code' in error ? String(error.code) : 'unreadable';
    return { path: file, exists: true, values: {}, error: reason };
  }
}

/** Shell variables win over the file, the same order dotenv uses when the gateway starts. */
export function effectiveEnv(file: EnvFile, env: NodeJS.ProcessEnv): Record<string, string | undefined> {
  return { ...file.values, ...env };
}

/** The shell over the one settings file over FACTORY_DEFINITION: the order the gateway, the CLI and the UI all use. */
export function settingsLayers(envFile: string, shellEnv: NodeJS.ProcessEnv, cwd: string = process.cwd()): DefinitionLayer {
  return layerDefinition(effectiveEnv(readEnvFile(envFile), shellEnv), cwd);
}

/** The merged settings; an invalid definition adds nothing here, and `config check` and `doctor` report it. */
export function settingsEnv(envFile: string, shellEnv: NodeJS.ProcessEnv, cwd: string = process.cwd()): Record<string, string | undefined> {
  return settingsLayers(envFile, shellEnv, cwd).env;
}

/** The merged settings for one CLI or UI context. */
export function contextEnv(context: { envFile: string; env: NodeJS.ProcessEnv; cwd?: string }): Record<string, string | undefined> {
  return settingsEnv(context.envFile, context.env, context.cwd);
}

/**
 * A `factory.env` left next to the settings file is never read, so its lines would be lost without a word. Appending
 * it keeps the old order (its values used to win over `.env`, and the last line for a name wins).
 */
export function retiredEnvFile(envFile: string, cwd: string): { path: string; fix: string } | undefined {
  const retired = path.resolve(cwd, RETIRED_ENV_FILE);
  if (retired === path.resolve(envFile) || !fs.existsSync(retired)) return undefined;
  return { path: retired, fix: `{ echo; cat ${retired}; } >> ${envFile} && chmod 600 ${envFile} && rm ${retired}   # moves its settings into the one settings file` };
}

/** Group or others can read the file: a secret kept there is then visible to every account on the machine. */
export function readableByOthers(file: string): boolean {
  return fs.existsSync(file) && (fs.statSync(file).mode & 0o077) !== 0;
}

const KEY_LINE = (key: string) => new RegExp(`^\\s*(export\\s+)?${key}\\s*=`);

/** Single quotes keep `#` and spaces literal in dotenv; a value needing them that holds a single quote is refused earlier. */
export function formatValue(value: string): string {
  const needsQuotes = /[#\s"]/.test(value) || value === '';
  return needsQuotes ? `'${value}'` : value;
}

/** Changes the last line for the key, the one the reader uses when a file has two (dotenv keeps the last). */
export function upsertLine(text: string, key: string, value: string): string {
  const line = `${key}=${formatValue(value)}`;
  const lines = text.length === 0 ? [] : text.replace(/\n$/, '').split('\n');
  const index = lines.findLastIndex((existing) => KEY_LINE(key).test(existing));
  if (index === -1) lines.push(line);
  else lines[index] = line;
  return `${lines.join('\n')}\n`;
}

export function removeLine(text: string, key: string): { text: string; removed: boolean } {
  const lines = text.replace(/\n$/, '').split('\n');
  const kept = lines.filter((existing) => !KEY_LINE(key).test(existing));
  return { text: kept.length === 0 ? '' : `${kept.join('\n')}\n`, removed: kept.length !== lines.length };
}

/** Temp file in the same folder, then rename, so a reader never meets a half-written file. */
export function writeFileAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}
