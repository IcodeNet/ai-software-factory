import fs from 'node:fs';
import path from 'node:path';

export interface DocEntry {
  /** Path under the docs folder, with forward slashes, such as `architecture/overview.md`. */
  path: string;
  title: string;
  /** The first folder, or `docs` for a file at the top. */
  section: string;
}

export interface DocHit {
  path: string;
  title: string;
  snippet: string;
}

/** Letters, digits and `._/-` only, ending in `.md`, with no `..` and no leading slash or dash. */
const DOC_PATH = /^(?![/-])(?!.*\.\.)[A-Za-z0-9._/-]{1,200}\.md$/;
const MAX_DOC_BYTES = 1_000_000;
const MAX_HITS = 20;
const SNIPPET_CHARS = 160;

export function isSafeDocPath(candidate: string): boolean {
  return DOC_PATH.test(candidate);
}

/** Takes the markdown marks off a line so a snippet or title reads as plain words. */
export function plainText(line: string): string {
  return line
    .replace(/^\s*(#+|[-*]|\d+\.)\s+/, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The first heading of any level, so a page that starts at `###` still gets a real title. */
function titleOf(text: string, fallback: string): string {
  const heading = /^#{1,4}\s+(.+)$/m.exec(text);
  const title = heading?.[1] === undefined ? '' : plainText(heading[1]);
  return title === '' ? fallback : title;
}

function walk(root: string, dir: string, found: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(root, full, found);
    else if (entry.isFile() && entry.name.endsWith('.md')) found.push(path.relative(root, full).split(path.sep).join('/'));
  }
}

/** Every markdown page under the docs folder, sorted by section then path. A missing folder is an empty list. */
export function listDocs(docsDir: string): DocEntry[] {
  if (!fs.existsSync(docsDir)) return [];
  const found: string[] = [];
  walk(docsDir, docsDir, found);
  return found
    .filter(isSafeDocPath)
    .sort()
    .map((relative) => {
      const text = fs.readFileSync(path.join(docsDir, relative), 'utf8').slice(0, 4000);
      return { path: relative, title: titleOf(text, relative), section: relative.includes('/') ? (relative.split('/')[0] ?? 'docs') : 'docs' };
    });
}

/** The text of one page, or undefined when the path is unsafe, missing, too big or leaves the docs folder (for example by a symlink). */
export function readDoc(docsDir: string, relative: string): string | undefined {
  if (!isSafeDocPath(relative)) return undefined;
  const full = path.join(docsDir, relative);
  try {
    const realRoot = fs.realpathSync(docsDir);
    const realFile = fs.realpathSync(full);
    if (!realFile.startsWith(`${realRoot}${path.sep}`)) return undefined;
    const stat = fs.statSync(realFile);
    if (!stat.isFile() || stat.size > MAX_DOC_BYTES) return undefined;
    return fs.readFileSync(realFile, 'utf8');
  } catch {
    return undefined;
  }
}

/** Pages that contain every word of the query, best first: a title match beats a body match. */
export function searchDocs(docsDir: string, query: string): DocHit[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word.length >= 2);
  if (words.length === 0) return [];
  const hits: Array<DocHit & { score: number }> = [];
  for (const entry of listDocs(docsDir)) {
    const text = readDoc(docsDir, entry.path);
    if (text === undefined) continue;
    const lower = text.toLowerCase();
    if (!words.every((word) => lower.includes(word))) continue;
    const inTitle = words.every((word) => entry.title.toLowerCase().includes(word));
    const line = text.split('\n').find((candidate) => candidate.toLowerCase().includes(words[0] ?? '')) ?? '';
    hits.push({ path: entry.path, title: entry.title, snippet: plainText(line).slice(0, SNIPPET_CHARS), score: inTitle ? 2 : 1 });
  }
  return hits
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, MAX_HITS)
    .map(({ score: _score, ...hit }) => hit);
}
