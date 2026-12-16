/**
 * Reads every path a `git diff` touches, for checks that must not miss one. Both sides count: the old path of a rename,
 * copy or delete as well as the new path. Names come from the `diff --git` header, the `rename`/`copy` lines and the
 * `---`/`+++` lines, with git's C-style quoting undone. A file section whose paths cannot be read makes the whole result
 * a failure, so a caller can refuse rather than let an odd name slip past.
 */
export type DiffPaths = { ok: true; paths: readonly string[] } | { ok: false; reason: string };

/** One file section of the diff: the paths it names, or why they could not be read. */
type SectionPaths = { ok: true; paths: string[] } | { ok: false; reason: string };

const HEADER = 'diff --git ';
const DEV_NULL = '/dev/null';

/** Extended header lines git writes between `diff --git` and the first hunk; anything else there is refused. */
const KNOWN_HEADER_LINE = /^(old mode |new mode |deleted file mode |new file mode |similarity index |dissimilarity index |index |rename from |rename to |copy from |copy to |--- |\+\+\+ )/;
/** Lines that end the header: after them come hunks or binary data, which are content, never paths. */
const HEADER_END = /^(@@ |Binary files |GIT binary patch)/;

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Undoes git's quoting of a path: `"a/caf\303\251"` becomes `a/café`. Returns undefined when the text is not a well-formed quoted name. */
export function unquoteGitPath(quoted: string): string | undefined {
  if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) return undefined;
  const bytes: number[] = [];
  const body = quoted.slice(1, -1);
  for (let i = 0; i < body.length; i += 1) {
    const char = String.fromCodePoint(body.codePointAt(i) ?? 0);
    if (char === '"') return undefined;
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'));
      i += char.length - 1;
      continue;
    }
    const next = body[i + 1] ?? '';
    const octal = /^[0-3][0-7]{2}/.exec(body.slice(i + 1, i + 4));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else if (next in ESCAPES) {
      bytes.push(ESCAPES[next] ?? 0);
      i += 1;
    } else {
      return undefined;
    }
  }
  return new TextDecoder('utf-8').decode(Uint8Array.from(bytes));
}

/** Length of the quoted name at the start of `text` (quotes included), or undefined when it is not closed. */
function quotedLength(text: string): number | undefined {
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === '\\') i += 1;
    else if (text[i] === '"') return i + 1;
  }
  return undefined;
}

/** A single name from a `---`, `+++`, `rename` or `copy` line. Unquoted names keep spaces; git adds a tab after a name with a space. */
function readName(text: string): string | undefined {
  if (text.startsWith('"')) return unquoteGitPath(text);
  const name = text.endsWith('\t') ? text.slice(0, -1) : text;
  return name.length > 0 && !name.includes('"') ? name : undefined;
}

function stripPrefix(name: string, prefix: 'a/' | 'b/'): string | undefined {
  if (!name.startsWith(prefix)) return undefined;
  const path = name.slice(prefix.length);
  return path.length > 0 ? path : undefined;
}

/**
 * Splits the two names of a `diff --git` header. Quoted names are exact. Two unquoted names are exact when the line has
 * one space or both halves are the same path; an unquoted rename with spaces is ambiguous and returns undefined.
 */
function splitHeader(rest: string): [string, string] | undefined {
  if (rest.startsWith('"')) {
    const length = quotedLength(rest);
    if (length === undefined || rest[length] !== ' ') return undefined;
    const first = unquoteGitPath(rest.slice(0, length));
    const second = readName(rest.slice(length + 1));
    return first !== undefined && second !== undefined ? [first, second] : undefined;
  }
  if (rest.endsWith('"')) {
    const start = rest.lastIndexOf(' "');
    if (start === -1) return undefined;
    const second = unquoteGitPath(rest.slice(start + 1));
    const first = rest.slice(0, start);
    return second !== undefined && !first.includes('"') ? [first, second] : undefined;
  }
  if (rest.includes('"')) return undefined;
  const spaces = rest.split(' ').length - 1;
  if (spaces === 1) {
    const [first = '', second = ''] = rest.split(' ');
    return [first, second];
  }
  const half = (rest.length - 1) / 2;
  const first = rest.slice(0, half);
  const second = rest.slice(half + 1);
  if (Number.isInteger(half) && rest[half] === ' ' && first.slice(2) === second.slice(2)) return [first, second];
  return undefined;
}

/** After the header, a text section holds only hunks; a binary one holds its one summary line or a binary patch. */
const HUNK_LINE = /^(@@|[ +\-\\]|$)/;
const BINARY_PATCH_LINE = /^(literal \d+|delta \d+|[A-Za-z][0-9A-Za-z!#$%&()*+\-;<=>?@^_`{|}~]*|)$/;

/** Checks the lines after the header, so text git does not write for a section (a combined diff, a merge note) fails it. */
function bodyIsWellFormed(body: string[]): boolean {
  const first = body[0];
  if (first === undefined) return true;
  const rest = body.slice(1);
  if (first.startsWith('GIT binary patch')) return rest.every((line) => BINARY_PATCH_LINE.test(line));
  if (first.startsWith('Binary files ')) return rest.every((line) => line === '');
  return body.every((line) => HUNK_LINE.test(line));
}

function parseSection(lines: string[]): SectionPaths {
  const headerLine = lines[0] ?? '';
  const paths: string[] = [];
  let pairNamed = { from: false, to: false };
  const bodyStart = lines.findIndex((line, index) => index > 0 && HEADER_END.test(line));
  if (bodyStart !== -1 && !bodyIsWellFormed(lines.slice(bodyStart))) return { ok: false, reason: `unexpected line after the header of "${headerLine}"` };
  for (const line of lines.slice(1, bodyStart === -1 ? undefined : bodyStart)) {
    if (line === '') continue;
    if (!KNOWN_HEADER_LINE.test(line)) return { ok: false, reason: `unexpected line in the header of "${headerLine}"` };
    const fileLine = /^(---|\+\+\+) (.*)$/.exec(line);
    if (fileLine) {
      const name = readName(fileLine[2] ?? '');
      if (name === DEV_NULL) continue;
      const path = name === undefined ? undefined : stripPrefix(name, fileLine[1] === '---' ? 'a/' : 'b/');
      if (path === undefined) return { ok: false, reason: `cannot read the path in "${line}"` };
      paths.push(path);
      continue;
    }
    const moveLine = /^(rename|copy) (from|to) (.*)$/.exec(line);
    if (moveLine) {
      const path = readName(moveLine[3] ?? '');
      if (path === undefined) return { ok: false, reason: `cannot read the path in "${line}"` };
      paths.push(path);
      pairNamed = { ...pairNamed, [moveLine[2] === 'from' ? 'from' : 'to']: true };
    }
  }
  const names = splitHeader(headerLine.slice(HEADER.length));
  const oldPath = names === undefined ? undefined : stripPrefix(names[0], 'a/');
  const newPath = names === undefined ? undefined : stripPrefix(names[1], 'b/');
  if (oldPath !== undefined && newPath !== undefined) return { ok: true, paths: [oldPath, newPath, ...paths] };
  if (names === undefined && pairNamed.from && pairNamed.to) return { ok: true, paths };
  return { ok: false, reason: `cannot read the paths in "${headerLine}"` };
}

/** Reads the paths a unified `git diff` touches. Fails on any file section it cannot read, and on text before the first section. */
export function parseDiffPaths(diff: string): DiffPaths {
  const lines = diff.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  const firstHeader = lines.findIndex((line) => line.startsWith(HEADER));
  const preamble = firstHeader === -1 ? lines : lines.slice(0, firstHeader);
  if (preamble.some((line) => line.trim() !== '')) return { ok: false, reason: 'the diff has text that is not part of a file section' };
  const paths = new Set<string>();
  let start = firstHeader;
  while (start !== -1 && start < lines.length) {
    const nextOffset = lines.slice(start + 1).findIndex((line) => line.startsWith(HEADER));
    const end = nextOffset === -1 ? lines.length : start + 1 + nextOffset;
    const section = parseSection(lines.slice(start, end));
    if (!section.ok) return section;
    for (const path of section.paths) paths.add(path);
    start = nextOffset === -1 ? -1 : end;
  }
  return { ok: true, paths: Object.freeze([...paths]) };
}
