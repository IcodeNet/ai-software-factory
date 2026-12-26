import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { factoryDefinitionSchema, type FactoryDefinition } from './schema';

export const MAX_DEFINITION_FILE_BYTES = 64 * 1024;
export const FILE_NOT_FOUND = '(root): file not found';

export type DefinitionLoadResult = { ok: true; definition: FactoryDefinition } | { ok: false; problems: string[] };
/** A file read also gives the SHA-256 of the exact bytes it parsed. */
export type DefinitionFileResult = { ok: true; definition: FactoryDefinition; sha256: string } | { ok: false; problems: string[] };

/** The parser's message can quote the file, which may hold a pasted secret, so only the position is kept. */
function whereInJson(error: unknown): string {
  const at = error instanceof Error ? /at position \d+(?: \(line \d+ column \d+\))?/.exec(error.message) : null;
  return at === null ? '' : ` ${at[0]}`;
}

/** Checks text already read; each problem names the field path, or `(root)`. */
export function parseDefinition(source: string): DefinitionLoadResult {
  let json: unknown;
  try {
    json = JSON.parse(source);
  } catch (error) {
    return { ok: false, problems: [`(root): not valid JSON${whereInJson(error)}`] };
  }
  const parsed = factoryDefinitionSchema.safeParse(json);
  if (parsed.success) return { ok: true, definition: parsed.data };
  return { ok: false, problems: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`) };
}

/** Reads one regular file of at most 64 KB; links and folders are refused, as for the routing rules. */
export function loadDefinition(file: string): DefinitionFileResult {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return { ok: false, problems: [FILE_NOT_FOUND] };
  }
  if (!stat.isFile()) return { ok: false, problems: ['(root): not a regular file (links and folders are refused)'] };
  if (stat.size > MAX_DEFINITION_FILE_BYTES) return { ok: false, problems: [`(root): file is ${stat.size} bytes; the limit is ${MAX_DEFINITION_FILE_BYTES}`] };
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (error) {
    return { ok: false, problems: [`(root): file cannot be read (${error instanceof Error && 'code' in error ? String(error.code) : 'unknown error'})`] };
  }
  const parsed = parseDefinition(bytes.toString('utf8'));
  return parsed.ok ? { ...parsed, sha256: createHash('sha256').update(bytes).digest('hex') } : parsed;
}
