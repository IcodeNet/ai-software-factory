import { parse } from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { shellQuote } from './fixes';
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

/**
 * dotenv's own reading takes time that grows with the square of a run of blank lines that no setting follows, and one
 * `config set` reads the file several times, so the last text read and its values are kept. A copy goes out each time.
 * The last file's text and values stay in memory until the next read, which replaces them when its text differs.
 */
let lastParsed: { text: string; values: Record<string, string> } | undefined;

function parseSettings(text: string): Record<string, string> {
  if (lastParsed?.text !== text) lastParsed = { text, values: parse(text) };
  return { ...lastParsed.values };
}

/** A missing or unreadable file is recorded, not thrown, so `config show` and `help` still work. */
export function readEnvFile(file: string): EnvFile {
  if (!fs.existsSync(file)) return { path: file, exists: false, values: {} };
  try {
    return { path: file, exists: true, values: parseSettings(fs.readFileSync(file, 'utf8')) };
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
  const [from, to] = [shellQuote(retired), shellQuote(envFile)];
  return { path: retired, fix: `{ echo; cat ${from}; } >> ${to} && chmod 600 ${to} && rm ${from}   # moves its settings into the one settings file` };
}

/** Group or others can read the file: a secret kept there is then visible to every account on the machine. */
export function readableByOthers(file: string): boolean {
  return fs.existsSync(file) && (fs.statSync(file).mode & 0o077) !== 0;
}

/**
 * One assignment as dotenv 17 reads it (its own `LINE` pattern, copied since it is not exported): `KEY=value` or
 * `KEY: value`, with an optional `export `, and a value in single, double or back quotes that may run over several
 * lines. Reading the file with the same pattern means a line inside another key's quoted value is never taken for an
 * assignment, and the whole of a value that spans several lines is replaced. The `d` flag only adds the offsets of
 * the groups; the pattern itself is dotenv's, and a test compares it with the installed copy.
 */
export const DOTENV_LINE = /(?:^|^)\s*(?:export\s+)?([\w.-]+)(?:\s*=\s*?|:\s+?)(\s*'(?:\\'|[^'])*'|\s*"(?:\\"|[^"])*"|\s*`(?:\\`|[^`])*`|[^#\r\n]+)?\s*(?:#.*)?(?:$|$)/dgm;

/**
 * The matches `text.matchAll(DOTENV_LINE)` finds, in time that grows with the length of the text. matchAll tries the
 * pattern at the start of every line, and from a line in a run of blank lines its `\s*` reads to the end of the run;
 * when no assignment follows, every line of the run fails the same way, so a long run takes time that grows with the
 * square of its length. From any start in a run of blank space the key can only begin at the first character that is
 * not blank space, so once one start fails, every later start up to that character fails too and is skipped.
 */
export function dotenvAssignments(text: string): RegExpExecArray[] {
  const line = new RegExp(DOTENV_LINE.source, 'dmy');
  const notSpace = /\S/g;
  const found: RegExpExecArray[] = [];
  let at = lineStartFrom(text, 0);
  while (at !== -1) {
    line.lastIndex = at;
    const match = line.exec(text);
    if (match !== null) {
      found.push(match);
      at = lineStartFrom(text, match.index + match[0].length);
      continue;
    }
    notSpace.lastIndex = at;
    const word = notSpace.exec(text);
    if (word === null) break;
    at = lineStartFrom(text, word.index + 1);
  }
  return found;
}

/** The first place at or after `from` where `^` matches in multiline mode, or -1 when there is none. */
function lineStartFrom(text: string, from: number): number {
  if (from === 0 || /[\n\r\u2028\u2029]/.test(text[from - 1] ?? '')) return from;
  const lineBreak = /[\n\r\u2028\u2029]/g;
  lineBreak.lastIndex = from;
  const found = lineBreak.exec(text);
  return found === null ? -1 : found.index + 1;
}

/** Where one assignment sits in the text: from the start of its key's line to the end of the line its value ends on. */
interface Span {
  start: number;
  end: number;
}

/** Every assignment of the key, in file order. dotenv reads `\r\n` and a lone `\r` as `\n`; the same-length stand-in keeps the offsets. */
function assignmentSpans(text: string, key: string): Span[] {
  const scanned = text.replace(/\r\n/g, ' \n').replace(/\r/g, '\n');
  const spans: Span[] = [];
  for (const match of dotenvAssignments(scanned)) {
    if (match[1] !== key) continue;
    const keyAt = match.index + match[0].indexOf(key);
    // The pattern's tail (`\s*(?:#.*)?`) runs on over blank lines and the comment line after the setting, so the span
    // ends with the value, or with the `=` or `:` when there is none, and those lines stay as they are.
    const lastAt = match.indices?.[2]?.[1] ?? separatorEnd(scanned, match.indices?.[1]?.[1] ?? keyAt + key.length);
    const lineEnd = scanned.indexOf('\n', lastAt);
    const end = lineEnd === -1 ? text.length : text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd;
    spans.push({ start: scanned.lastIndexOf('\n', keyAt - 1) + 1, end });
  }
  return spans;
}

/** Just after the `=` or `:` that follows the key, past any blank space dotenv allows before it. */
function separatorEnd(text: string, keyEnd: number): number {
  let at = keyEnd;
  while (at < text.length && text[at] !== '=' && text[at] !== ':') at += 1;
  return at + 1;
}

/** Single quotes keep `#` and spaces literal in dotenv; a value needing them that holds a single quote is refused earlier. */
export function formatValue(value: string): string {
  const needsQuotes = /[#\s"]/.test(value) || value === '';
  return needsQuotes ? `'${value}'` : value;
}

/** Changes the last assignment for the key, the one dotenv keeps when a file has two, all of its lines included. */
export function upsertLine(text: string, key: string, value: string): string {
  const line = `${key}=${formatValue(value)}`;
  const last = assignmentSpans(text, key).at(-1);
  if (last !== undefined) {
    const changed = `${text.slice(0, last.start)}${line}${text.slice(last.end)}`;
    return changed.endsWith('\n') ? changed : `${changed}\n`;
  }
  const body = text.replace(/\n$/, '');
  return body.length === 0 ? `${line}\n` : `${body}\n${line}\n`;
}

export function removeLine(text: string, key: string): { text: string; removed: boolean } {
  const spans = assignmentSpans(text, key);
  if (spans.length === 0) return { text, removed: false };
  let kept = '';
  let from = 0;
  for (const span of spans) {
    kept += text.slice(from, span.start);
    // The line break after the assignment goes with it.
    from = text.startsWith('\r\n', span.end) ? span.end + 2 : text[span.end] === '\n' || text[span.end] === '\r' ? span.end + 1 : span.end;
  }
  kept += text.slice(from);
  return { text: kept.trim() === '' ? '' : kept.endsWith('\n') ? kept : `${kept}\n`, removed: true };
}

/** Temp file in the same folder, then rename, so a reader never meets a half-written file. */
export function writeFileAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode: 0o600 });
  fs.renameSync(temp, file);
}
