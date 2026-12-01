/**
 * CODEOWNERS parsing with the standard rules: gitignore-style patterns, the last matching line wins, a line with no
 * owners clears ownership, and `!` negation or `[...]` ranges are not supported (such lines are skipped).
 */
export interface CodeownersRule {
  pattern: string;
  owners: string[];
  /** 1-based line in the file, for evidence. */
  line: number;
  regex: RegExp;
}

export interface ParsedCodeowners {
  rules: CodeownersRule[];
  /** Lines the rules ignore, with the reason, so an operator can fix them. */
  invalid: { line: number; reason: string }[];
}

/** Searched in this order; the first file found is used. */
export const CODEOWNERS_LOCATIONS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;

const OWNER_TOKEN = /^(@[A-Za-z0-9][A-Za-z0-9-]*(\/[A-Za-z0-9._-]+)?|[^@\s]+@[^@\s]+\.[^@\s]+)$/;

function escapeRegex(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, '\\$&');
}

function globBody(glob: string): string {
  let out = '';
  for (let index = 0; index < glob.length; index++) {
    const char = glob[index] as string;
    const atSegmentStart = index === 0 || glob[index - 1] === '/';
    if (char === '*' && glob[index + 1] === '*') {
      const next = glob[index + 2];
      if (atSegmentStart && next === '/') {
        out += '(?:.*/)?';
        index += 2;
      } else if (atSegmentStart && next === undefined) {
        out += '.*';
        index += 1;
      } else {
        out += '[^/]*';
        index += 1;
      }
    } else if (char === '*') {
      out += '[^/]*';
    } else if (char === '?') {
      out += '[^/]';
    } else {
      out += escapeRegex(char);
    }
  }
  return out;
}

/**
 * A pattern with a slash at the start or in the middle is rooted; otherwise it matches at any depth. A trailing
 * slash means a directory. A match on a directory covers everything below it, except that a final segment with a
 * wildcard (for example `docs/*`) matches only that level, as the CODEOWNERS rules document.
 */
export function patternToRegex(rawPattern: string): RegExp {
  let pattern = rawPattern.startsWith('\\#') ? rawPattern.slice(1) : rawPattern;
  const directoryOnly = pattern.endsWith('/');
  if (directoryOnly) pattern = pattern.slice(0, -1);
  const rooted = pattern.startsWith('/') || pattern.includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  const lastSegment = pattern.split('/').pop() ?? '';
  const lastHasWildcard = /[*?]/.test(lastSegment);
  const prefix = rooted || pattern.startsWith('**/') ? '^' : '^(?:.*/)?';
  const body = globBody(pattern);
  if (directoryOnly) return new RegExp(`${prefix}${body}/.+$`);
  if (lastHasWildcard) return new RegExp(`${prefix}${body}$`);
  return new RegExp(`${prefix}${body}(?:/.+)?$`);
}

/** Splits on unescaped whitespace, so `\ ` inside a path stays part of the pattern. */
function splitLine(line: string): string[] {
  return line
    .split(/(?<!\\)\s+/)
    .filter((part) => part.length > 0)
    .map((part) => part.replace(/\\ /g, ' '));
}

function stripComment(line: string): string {
  const hash = line.search(/(?<!\\)#/);
  return (hash === -1 ? line : line.slice(0, hash)).trim();
}

export function parseCodeowners(text: string): ParsedCodeowners {
  const rules: CodeownersRule[] = [];
  const invalid: ParsedCodeowners['invalid'] = [];
  text.split(/\r?\n/).forEach((rawLine, index) => {
    const line = index + 1;
    const content = stripComment(rawLine);
    if (content.length === 0) return;
    const [pattern, ...owners] = splitLine(content);
    if (pattern === undefined) return;
    if (pattern.startsWith('!')) return invalid.push({ line, reason: 'negation (!) is not supported' });
    if (/(?<!\\)\[/.test(pattern)) return invalid.push({ line, reason: 'character ranges ([...]) are not supported' });
    const badOwner = owners.find((owner) => !OWNER_TOKEN.test(owner));
    if (badOwner !== undefined) return invalid.push({ line, reason: 'owner is not a @user, @org/team or email' });
    rules.push({ pattern, owners, line, regex: patternToRegex(pattern) });
    return undefined;
  });
  return { rules, invalid };
}

/** Last match wins. Undefined when no line matches; an empty owners list when the winning line clears ownership. */
export function ownersFor(parsed: Pick<ParsedCodeowners, 'rules'>, file: string): CodeownersRule | undefined {
  const normalised = file.replace(/\\/g, '/').replace(/^\.?\//, '');
  let winner: CodeownersRule | undefined;
  for (const rule of parsed.rules) if (rule.regex.test(normalised)) winner = rule;
  return winner;
}
