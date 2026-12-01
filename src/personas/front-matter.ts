/**
 * Reads the small front-matter subset persona files use: `key: value`, inline lists `[a, b]`, block lists of
 * `- item`, and one level of nested map. Anything else is an error, so a typo cannot silently drop a rule.
 */
export type FrontMatterValue = string | string[] | { [key: string]: string | string[] };

export class FrontMatterError extends Error {
  constructor(reason: string) {
    super(`front matter: ${reason}`);
    this.name = 'FrontMatterError';
  }
}

export interface ParsedDocument {
  data: Record<string, FrontMatterValue>;
  body: string;
}

const KEY_LINE = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s+(.*))?$/;
const LIST_ITEM = /^-\s+(.*)$/;

function unquote(text: string): string {
  const trimmed = text.trim();
  const isQuoted = trimmed.length >= 2 && (trimmed[0] === '"' || trimmed[0] === "'") && trimmed.at(-1) === trimmed[0];
  return isQuoted ? trimmed.slice(1, -1) : trimmed;
}

function scalarOrInlineList(text: string): string | string[] {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[')) return unquote(trimmed);
  if (!trimmed.endsWith(']')) throw new FrontMatterError(`unclosed list ${trimmed}`);
  const inner = trimmed.slice(1, -1).trim();
  return inner === '' ? [] : inner.split(',').map(unquote);
}

interface Line {
  indent: number;
  text: string;
  number: number;
}

/** Parses the lines under a key: either a block list or a nested map, judged by the first line. */
function parseBlock(lines: Line[], start: number, parentIndent: number): { value: string[] | Record<string, string | string[]>; next: number } {
  const first = lines[start];
  if (!first || first.indent <= parentIndent) return { value: [], next: start };
  const indent = first.indent;
  if (LIST_ITEM.test(first.text)) {
    const items: string[] = [];
    let index = start;
    for (let line = lines[index]; line && line.indent >= indent; line = lines[++index]) {
      const match = LIST_ITEM.exec(line.text);
      if (!match || line.indent !== indent) throw new FrontMatterError(`line ${line.number}: expected a list item`);
      items.push(unquote(match[1] ?? ''));
    }
    return { value: items, next: index };
  }
  const map: Record<string, string | string[]> = {};
  let index = start;
  while (lines[index] && (lines[index] as Line).indent >= indent) {
    const line = lines[index] as Line;
    const match = KEY_LINE.exec(line.text);
    if (!match || line.indent !== indent) throw new FrontMatterError(`line ${line.number}: expected key: value`);
    const key = match[1] as string;
    if (match[2] !== undefined && match[2].trim() !== '') {
      map[key] = scalarOrInlineList(match[2]);
      index += 1;
      continue;
    }
    const nested = parseBlock(lines, index + 1, indent);
    if (!Array.isArray(nested.value)) throw new FrontMatterError(`line ${line.number}: maps nest one level only`);
    map[key] = nested.value;
    index = nested.next;
  }
  return { value: map, next: index };
}

export function parseFrontMatter(source: string): ParsedDocument {
  const normalised = source.replace(/\r\n/g, '\n');
  if (!normalised.startsWith('---\n')) throw new FrontMatterError('file must start with ---');
  const end = normalised.indexOf('\n---', 3);
  if (end === -1) throw new FrontMatterError('closing --- not found');
  const header = normalised.slice(4, end);
  const afterFence = normalised.slice(end + 4);
  const body = afterFence.replace(/^[^\n]*\n/, '').trim();

  const lines: Line[] = header
    .split('\n')
    .map((raw, offset) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim(), number: offset + 2 }))
    .filter((line) => line.text !== '' && !line.text.startsWith('#'));

  const data: Record<string, FrontMatterValue> = {};
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] as Line;
    const match = KEY_LINE.exec(line.text);
    if (!match || line.indent !== 0) throw new FrontMatterError(`line ${line.number}: expected a top-level key`);
    const key = match[1] as string;
    if (key in data) throw new FrontMatterError(`line ${line.number}: duplicate key ${key}`);
    if (match[2] !== undefined && match[2].trim() !== '') {
      data[key] = scalarOrInlineList(match[2]);
      index += 1;
      continue;
    }
    const block = parseBlock(lines, index + 1, 0);
    data[key] = block.value;
    index = block.next;
  }
  return { data, body };
}
