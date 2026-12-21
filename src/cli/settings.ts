import { AGENT_RUNNERS, ConfigError, DECISION_PROVIDERS, MODEL_PROVIDERS, loadConfig } from '../config/env';
import { SETTING_META, type SettingType } from './settings-meta';
import { hrefAsWritten, MASKED_USERINFO, maskLeftovers, parsedUrl } from '../mcp/safe-text';

export interface Setting {
  name: string;
  group: string;
  type: SettingType;
  description: string;
  secret: boolean;
  required: boolean;
  requiredWhen?: string;
  default?: string;
  allowed?: string[];
  /** Plain words for the numbers the schema accepts, read from the schema itself, e.g. "1 or more". */
  range?: string;
}

/** An invented 16+ character value so the schema parses; it is never shown. */
const PROBE_SECRET = 'factory-schema-probe-value';
const SECRET_NAME = /(_API_KEY|_TOKEN|_SECRET|_SECRETS)$/;
const SETTING_NAME = /^[A-Z][A-Z0-9_]*$/;

/** The schema is not exported, so its keys are read back by watching which variables loadConfig asks for. */
export function schemaKeys(): string[] {
  const seen: string[] = [];
  const target: Record<string, string> = { WEBHOOK_SECRET: PROBE_SECRET };
  const watched = new Proxy(target, {
    get(object, key) {
      const isSettingName = typeof key === 'string' && SETTING_NAME.test(key);
      if (isSettingName && !seen.includes(key)) seen.push(key);
      return Reflect.get(object, key);
    },
  });
  loadConfig(watched);
  return seen;
}

function issuesFor(env: Record<string, string | undefined>): string[] {
  try {
    return loadConfig(env).scansDisabled.map((issue) => `${issue}. The gateway starts with scans off until this is fixed`);
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
}

function defaultsByKey(): Record<string, unknown> {
  const parsed: Record<string, unknown> = loadConfig({ WEBHOOK_SECRET: PROBE_SECRET });
  return parsed;
}

function describeDefault(value: unknown): string | undefined {
  if (Array.isArray(value)) return value.length > 0 ? value.join(',') : undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  return undefined;
}

/** Their schema is `enum().optional().or('')`, so its error says only "Invalid input" and no choices can be read from it. */
const RUNNER_ROLE_KEYS: ReadonlySet<string> = new Set(['AGENT_RUNNER_IMPLEMENT', 'AGENT_RUNNER_REPAIR', 'AGENT_RUNNER_REVIEW']);

/** Whole-number limits are found by trying the schema, so the hint is the rule and not a copy of it. */
const UPPER_PROBES = [1, 2, 3, 5, 10, 100, 1000, 65535, 65536, 99999999] as const;

function accepts(name: string, value: number): boolean {
  return validateValue(name, String(value)) === undefined;
}

/**
 * Says the limits of a number setting in words, read from the schema itself so the page cannot show a rule that has
 * drifted. Returns undefined when the setting has no limit worth showing.
 */
function rangeWords(name: string, type: SettingType): string | undefined {
  if (type !== 'integer' && type !== 'number') return undefined;
  const floor = accepts(name, -1) ? undefined : accepts(name, 0) ? 0 : accepts(name, 1) ? 1 : undefined;
  if (floor === undefined) return undefined;
  const topProbe = [...UPPER_PROBES].reverse().find((probe) => accepts(name, probe));
  const hasCeiling = !accepts(name, 99999999);
  if (!hasCeiling) return `${floor} or more`;
  if (type === 'number') return `${floor} to 1`;
  if (topProbe === undefined) return undefined;
  const next = UPPER_PROBES[UPPER_PROBES.indexOf(topProbe) + 1];
  const exact = next !== undefined && !accepts(name, topProbe + 1) ? topProbe : undefined;
  return exact === undefined ? `${floor} or more, with an upper limit` : `${floor} to ${exact}`;
}

/** Enum choices are read from the schema's own error for a value it cannot accept. A boolean always offers the two canonical words, not every synonym zod's stringbool() accepts (true/1/yes/on/y/enabled, false/0/no/off/n/disabled). */
function allowedValues(name: string, type: SettingType): string[] | undefined {
  if (type === 'boolean') return ['true', 'false'];
  if (name === 'DECISION_CHAIN') return [...DECISION_PROVIDERS];
  if (name === 'MODEL_CHAIN_LOW' || name === 'MODEL_CHAIN_HIGH') return [...MODEL_PROVIDERS];
  if (RUNNER_ROLE_KEYS.has(name)) return [...AGENT_RUNNERS];
  const mayHaveChoices = type === 'enum' || type === 'list';
  if (!mayHaveChoices) return undefined;
  const issue = issuesFor({ WEBHOOK_SECRET: PROBE_SECRET, [name]: '~not-a-choice~' }).find((line) => line.startsWith(`${name}:`) || line.startsWith(`${name}.`));
  if (issue === undefined) return undefined;
  const many = /expected one of (.+)$/.exec(issue)?.[1];
  if (many !== undefined) return many.split('|').map((choice) => choice.replace(/^"|"$/g, ''));
  /** A one-member zod enum says "expected \"x\"", not "expected one of ..." -- BUILT_IN_HOOK_IDS is exactly this case today. */
  const single = /expected ("[^"]+")$/.exec(issue)?.[1];
  return single === undefined ? undefined : [single.replace(/^"|"$/g, '')];
}

function requiredKeys(): string[] {
  return issuesFor({})
    .filter((line) => line.endsWith(': is required'))
    .map((line) => line.slice(0, line.indexOf(':')));
}

/** Every setting the gateway reads, in schema order. Built once; the schema cannot change at run time. */
function buildSettings(): Setting[] {
  const defaults = defaultsByKey();
  const required = requiredKeys();
  return schemaKeys().map((name) => {
    const meta = SETTING_META[name];
    if (meta === undefined) throw new Error(`settings-meta has no entry for ${name}`);
    const secret = meta.secret === true;
    const fallback = secret ? undefined : describeDefault(defaults[name]);
    const allowed = allowedValues(name, meta.type);
    const range = secret ? undefined : rangeWords(name, meta.type);
    return {
      name,
      group: meta.group,
      type: meta.type,
      description: meta.description,
      secret,
      required: required.includes(name),
      ...(meta.requiredWhen === undefined ? {} : { requiredWhen: meta.requiredWhen }),
      ...(fallback === undefined ? {} : { default: fallback }),
      ...(allowed === undefined ? {} : { allowed }),
      ...(range === undefined ? {} : { range }),
    };
  });
}

let cached: Setting[] | undefined;

export function listSettings(): Setting[] {
  cached ??= buildSettings();
  return cached;
}

export function findSetting(name: string): Setting | undefined {
  return listSettings().find((setting) => setting.name === name);
}

/** Second opinion on the secret flag, from the naming rule every secret in env.ts follows. */
export function looksSecretByName(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** Closest known names by shared prefix, for a did-you-mean line. */
export function suggestNames(name: string): string[] {
  const upper = name.toUpperCase();
  const exact = listSettings().filter((setting) => setting.name === upper);
  if (exact.length > 0) return exact.map((setting) => setting.name);
  const stem = upper.split('_')[0] ?? upper;
  return listSettings()
    .filter((setting) => setting.name.startsWith(stem))
    .map((setting) => setting.name)
    .slice(0, 3);
}

export { issuesFor as configIssues };

/** Checks one value on its own; rules that tie two settings together are left to `config check`. */
export function validateValue(name: string, value: string): string | undefined {
  const issue = issuesFor({ WEBHOOK_SECRET: PROBE_SECRET, [name]: value }).find((line) => line.startsWith(`${name}:`) || line.startsWith(`${name}.`));
  return issue?.slice(issue.indexOf(':') + 1).trim();
}

/**
 * The value with the user name and password of a URL (`https://user:pass@host`) shown as `***`, wherever a value is
 * shown. The URL is read the way a browser reads it (`new URL()`): the user part ends at the last `@` before the host,
 * and `http:user:pass@host` without `//` counts. A value with an `@` that is not such a URL keeps only what follows its
 * last `@` before any `?` or `#` when the text before it holds a `:` or `/`, since that text may be a user name and
 * password; an email address such as `bot@acme-widgets.example` has neither and is shown as written. The query (`?…`)
 * and fragment (`#…`) of an address with a scheme, other than a file path, are shown as `?***` and `#***` when they are
 * not empty, since a token is often written there; the path is kept. A value that holds several addresses has each one
 * masked.
 *
 * Fail safe: whenever there is doubt about where an address's query or fragment ends, more is hidden, never less. So
 * the query and fragment are masked first, from the value as written, and only then the user parts, which can then
 * only hide more; and an address that `new URL()` cannot read is hidden from its first `?` or `#` that has text after it.
 */
export function maskUrlCredentials(value: string): string {
  if (!/[@?#]/.test(value)) return value;
  // `new URL()` reads later addresses in a list as part of the first one's host or path, so the value is cut first.
  const parts = value.split(/([\s,;]+)/);
  for (let start = 0; start < parts.length; ) {
    const end = addressEnd(parts, start);
    maskQuery(parts, start, end);
    start = end;
  }
  // User parts last, so they can only hide more: the whole value's, any cut by the split, then each piece's.
  const pieces = maskLeftovers(maskLeadingUserPart(value, parts.join(''))).split(/([\s,;]+)/);
  for (let index = 0; index < pieces.length; index += 2) pieces[index] = maskOneUrl(pieces[index] ?? '');
  return maskLeftovers(pieces.join(''));
}

/** What a query and a fragment are shown as. */
const MASKED_QUERY = `?${MASKED_USERINFO}`;
const MASKED_FRAGMENT = `#${MASKED_USERINFO}`;

const SCHEME_AT_START = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** Whether `new URL()` can read the piece as an address at all: without a scheme at the start it throws. */
const startsWithScheme = (piece: string): boolean => SCHEME_AT_START.test(piece) && !looksLikePath(piece);

/**
 * Whether the piece is an address with a host. Text that cannot have a host (`http:?`, `x:/`, no scheme) is turned
 * away before `new URL()`, which throws on much of it and is slow when it does.
 */
function isAddressWithHost(piece: string): boolean {
  const scheme = SCHEME_AT_START.exec(piece)?.[0];
  if (scheme === undefined) return false;
  const rest = piece.slice(scheme.length);
  const afterSlashes = SPECIAL_SCHEMES.has(scheme.toLowerCase()) ? rest.replace(/^[/\\]*/, '') : rest.startsWith('//') ? rest.slice(2) : '';
  if (afterSlashes === '' || /^[/\\?#]/.test(afterSlashes)) return false;
  return (parsedUrl(piece)?.host ?? '') !== '';
}

/**
 * Where a query or fragment stands in the text read so far: none yet, only a bare `?`, `?#` or `#` (`new URL()` reads
 * these as empty), or one with text in it. `new URL()` drops tabs and line breaks, so they do not count as text.
 */
type TailState = 'none' | 'bare-query' | 'bare-both' | 'bare-fragment' | 'filled';

function readTail(state: TailState, text: string): TailState {
  if (state === 'filled') return state;
  let next = state;
  let at = 0;
  if (next === 'none') {
    at = text.search(/[?#]/);
    if (at === -1) return 'none';
    next = text[at] === '?' ? 'bare-query' : 'bare-fragment';
    at += 1;
  }
  for (; at < text.length; at += 1) {
    const char = text[at];
    if (char === '\t' || char === '\n' || char === '\r') continue;
    if (next !== 'bare-query' || char !== '#') return 'filled';
    next = 'bare-both';
  }
  return next;
}

/**
 * The index of the piece where the next address starts, or the end. The split cuts an address wherever a separator or
 * blank space stands in it (`https://d.example/api;jsessionid=abc?token=…`, `https://h.example/?;token=…`), so the
 * pieces after it belong to it up to the next piece that is an address with a host. That piece is still read as part
 * of the query when the query so far is only a bare `?` or `#`, as `new URL()` reads it. When the first piece cannot
 * be an address at all, any piece that starts with a scheme starts the next one (`foo localhost:3000/?…`).
 */
function addressEnd(parts: readonly string[], start: number): number {
  const isUrl = startsWithScheme(parts[start] ?? '');
  let tail = readTail('none', parts[start] ?? '');
  for (let index = start + 2; index < parts.length; index += 2) {
    const piece = parts[index] ?? '';
    const startsNext = isUrl ? !tail.startsWith('bare') && isAddressWithHost(piece) : startsWithScheme(piece);
    if (startsNext) return index;
    tail = readTail(readTail(tail, parts[index - 1] ?? ''), piece);
  }
  return parts.length;
}

/**
 * The pieces from `start` to `end` (one address, see {@link addressEnd}), as written, with the query and fragment
 * shown as {@link MASKED_QUERY} and {@link MASKED_FRAGMENT} when `new URL()` reads the joined text as having one that
 * is not empty: from the first `?` or `#`, since either one ends the host or, without a host, the path; the pieces
 * after it are shown as `***`. Any address with a scheme counts, with or without a host (`jdbc:mysql://h/db?…`,
 * `localhost:3000/?…`), but not a file path; this can hide the query of text such as `a:b?c`, which is safe. When
 * `new URL()` cannot read the joined text, it is hidden from its first `?` or `#` that has text after it. A separator
 * at the very end of the value is left out, so `https://h.example/?;` stays as written.
 */
function maskQuery(parts: string[], start: number, end: number): void {
  let markPiece = -1;
  for (let index = start; index < end && markPiece === -1; index += 2) if (/[?#]/.test(parts[index] ?? '')) markPiece = index;
  if (markPiece === -1 || !startsWithScheme(parts[start] ?? '')) return;
  const textEnd = end === parts.length && end - 2 > start && parts[end - 1] === '' ? end - 2 : end;
  const written = parts.slice(start, textEnd).join('');
  const url = parsedUrl(written);
  if (url === undefined) {
    const mark = written.search(/[?#]/);
    if (!/[^\s,;?#]/.test(written.slice(mark + 1))) return;
    const piece = parts[markPiece] ?? '';
    const at = piece.search(/[?#]/);
    parts[markPiece] = `${piece.slice(0, at)}${piece[at] === '?' ? MASKED_QUERY : MASKED_FRAGMENT}`;
  } else if (url.search === '' && url.hash === '') {
    return;
  } else {
    parts[markPiece] = maskedMarks(parts[markPiece] ?? '', url);
  }
  for (let index = markPiece + 2; index < end; index += 2) if (parts[index] !== '') parts[index] = MASKED_USERINFO;
}

/** The piece cut at its first `?` or `#`, with the marks `url` (read from the whole address) says are not empty. */
function maskedMarks(piece: string, url: URL): string {
  const queryAt = piece.indexOf('?');
  const hashAt = piece.indexOf('#');
  const queryFirst = queryAt !== -1 && (hashAt === -1 || queryAt < hashAt);
  if (!queryFirst) return `${piece.slice(0, hashAt)}${MASKED_FRAGMENT}`;
  // A fragment that starts in a later piece is hidden with the rest, so this `?` stands for it too.
  const query = url.search !== '' || hashAt === -1 ? MASKED_QUERY : '?';
  const fragment = hashAt === -1 ? '' : url.hash !== '' ? MASKED_FRAGMENT : '#';
  return `${piece.slice(0, queryAt)}${query}${fragment}`;
}

/** The schemes after which `new URL()` skips any run of slashes or backslashes, and ends the user part at a `\` too. */
const SPECIAL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

/**
 * The user part masked at the start of `shown` (the value with its queries masked), when `new URL()` reads the value
 * as written as one address with one. The user part stands before any `?` or `#`, which query masking leaves as written.
 */
function maskLeadingUserPart(value: string, shown: string): string {
  const url = parsedUrl(value.trim());
  if (url === undefined || (url.username === '' && url.password === '')) return shown;
  const userPart = SPECIAL_SCHEMES.has(url.protocol) ? /^([^:]*:[/\\\t\n\r]*)[^/\\?#]*@/ : /^([^:]*:[/\t\n\r]*)[^/?#]*@/;
  return shown.replace(userPart, `$1${MASKED_USERINFO}@`);
}

/** A file path (`/work/@acme/widget`, `./x`, `~/x`, `C:\\work\\@acme`) holds no user name or password. */
function looksLikePath(value: string): boolean {
  return /^(?:[/~]|\.{1,2}[/\\]|[A-Za-z]:[/\\])/.test(value);
}

function maskOneUrl(value: string): string {
  // A piece with no `:` or `/` can neither parse as an address nor hold a user name and password before its `@`.
  if (!value.includes('@') || !/[:/]/.test(value)) return value;
  const written = value.trim();
  const url = parsedUrl(written);
  if (url !== undefined && url.host !== '') {
    // A user part that is only `***` is already shown masked; rewriting it would change how a shown value reads.
    if ((url.username === '' || url.username === MASKED_USERINFO) && url.password === '') return value;
    // The query and fragment are kept as written and masked by the caller, so a value shown once reads the same when
    // masked again; only the text before them says whether the host was written bare.
    const markAt = written.search(/[?#]/);
    const tail = markAt === -1 ? '' : written.slice(markAt);
    const bare = url.pathname === '/' && !written.slice(0, written.length - tail.length).endsWith('/');
    url.username = MASKED_USERINFO;
    url.password = '';
    url.search = '';
    url.hash = '';
    return `${hrefAsWritten(url, bare)}${tail}`;
  }
  if (looksLikePath(written)) return value;
  // An `@` in the query or fragment is not a user part, and the text up to a `//` before the user part is a scheme.
  const head = written.split(/[?#]/, 1)[0] ?? '';
  const lastAt = head.lastIndexOf('@');
  // A scheme and slashes before a `***` that is already shown stay, so a shown value masked again reads the same.
  if (lastAt === -1 || !/[:/]/.test(head.slice(0, lastAt)) || /^[A-Za-z][A-Za-z0-9+.-]*:[/\\]*\*\*\*$/.test(head.slice(0, lastAt))) return value;
  const slashes = head.lastIndexOf('//', lastAt);
  return `${slashes === -1 ? '' : written.slice(0, slashes + 2)}${MASKED_USERINFO}${written.slice(lastAt)}`;
}
