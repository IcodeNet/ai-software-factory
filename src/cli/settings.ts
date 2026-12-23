import { AGENT_RUNNERS, ConfigError, DECISION_PROVIDERS, MODEL_PROVIDERS, loadConfig } from '../config/env';
import { SETTING_META, type SettingType } from './settings-meta';
import { MASKED_USERINFO, parsedUrl, schemeUserParts } from '../mcp/safe-text';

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
 * The value as it may be shown wherever a value is shown: the user name and password of an address (`***@`), and
 * the query (`?…`) and fragment (`#…`) of an address, where a token is often written, are shown as `***`. The scheme,
 * host and path are kept as written. Pass the setting's name so a setting of type `url` is read as one address.
 *
 * Safe by construction: each rule below marks the stretches it would hide on the value as written, and the union of
 * the stretches is hidden in one go. No rule reads another rule's output, so a rule can only add to what is hidden,
 * in any order; when a rule is unsure where an address part ends, it marks more. The rules:
 *
 * - The user part after `//`, up to the last `@` before the next `/`, as git and database clients read it, so a `#`
 *   or `?` in a password cannot end it; after a leading `/\`, `\/` or `\\`, up to the last `@` before either slash;
 *   and the same after any named scheme with any run of slashes or backslashes (`http:u:p@host`).
 * - The user part that `new URL()` reads, for the whole value and for each address in it.
 * - A piece with an `@` that `new URL()` cannot read as an address with a host, other than a file path or an email
 *   address: everything before its last `@`, when that text holds a `:` or `/`.
 * - A setting of type `url` is read whole by `new URL()`, as `fetch` reads it, and everything after its first `?` or
 *   `#` is hidden. Any other value can hold several addresses (a command, a list): an address starts at a scheme or
 *   `//` anywhere in a piece (`--url=https://…`, `"https://…"`), or at `/\`, `\/` or `\\`, which a browser reads as
 *   `//`, but not at the slashes after a drive letter (`--dir=C:\\work\\a?b`), and its query and fragment are hidden up to the next address that has a host and stands at the start of a piece or behind a flag or a quote; that next address has its
 *   path hidden too when the query or fragment before it holds text (a list separator after a bare `?` or `#` counts), and so does every address after it. When
 *   `new URL()` cannot read it, everything after its first `?` or `#` is hidden. After a `jdbc:sqlserver:`, `jdbc:jtds:sqlserver:` or
 *   `mssql:` scheme, everything after the first `;` is hidden too (`;password=…`).
 */
export function maskUrlCredentials(value: string, name?: string): string {
  urlCache = new Map();
  let shown = maskOnce(value, name);
  for (let pass = 1; pass < MAX_PASSES && shown !== value; pass += 1) {
    const again = maskOnce(shown, name);
    if (again === shown) break;
    shown = again;
  }
  urlCache = new Map();
  return shown;
}

/**
 * A `***` can cover the mark that told one address from the next (a `?`, a scheme), so the shown text can read as one
 * address where the value held two, and masking it again hides more. It is masked again until nothing changes, so a
 * shown value sent back reads the same. Each pass only hides more; the cap bounds the time on a hostile value. For
 * rare jumbled text the cap can return text that changes when masked again, which is safe: it only hides more.
 */
const MAX_PASSES = 6;

function maskOnce(value: string, name: string | undefined): string {
  if (!/[@?#]/.test(value) && !SEMICOLON_SCHEME.test(value)) return value;
  const hidden = new Uint8Array(value.length);
  const mark = (start: number, end: number, kind: Kind): void => {
    for (let at = start; at < end; at += 1) if ((hidden[at] ?? 0) < kind) hidden[at] = kind;
  };
  for (const match of value.matchAll(SLASHES_TO_LAST_AT)) mark(match.index + (match[1]?.length ?? 2), match.index + match[0].length - 1, WHOLE);
  for (const [start, end] of schemeUserParts(value)) mark(start, end, WHOLE);
  markUrlUserPart(value, 0, mark);
  markPieces(value, mark);
  const whole = name !== undefined && SETTING_META[name]?.type === 'url' ? readUrl(value.trim()) : undefined;
  if (whole !== undefined) markTail(value, 0, whole, WHOLE, mark);
  return render(value, hidden);
}

/** How a hidden character is shown: as part of one `***` (a user part), or with blank space and list separators kept (a query that runs over several items of a list). */
type Kind = 1 | 2;
const WHOLE: Kind = 2;
const KEEP_SEPARATORS: Kind = 1;
type Mark = (start: number, end: number, kind: Kind) => void;

/**
 * `//` up to the last `@` before the next `/`, as git reads it; or a run of two or more slashes that holds a backslash
 * (`/\`, `\\`, `/\/`, `///\`) up to the last `@` before either slash, as a browser reads it. The run is matched only
 * from its first slash, so a long run is read once.
 */
const SLASHES_TO_LAST_AT = /\/\/[^/]*@|(?<![/\\])(?=[/\\]*\\)([/\\]{2,})[^/\\]*@/g;
const SEMICOLON_SCHEME = /(?:jdbc:(?:jtds:)?sqlserver|mssql):/i;
const SEMICOLON_SCHEME_AT_START = /^(?:jdbc:(?:jtds:)?sqlserver|mssql):/i;
const SEPARATOR = /[\s,;]/;

/** Each run of hidden characters becomes one `***`; a separator hidden only as part of a query is shown, so a list still reads as a list. */
function render(value: string, hidden: Uint8Array): string {
  let out = '';
  let starred = false;
  for (let at = 0; at < value.length; at += 1) {
    const kind = hidden[at] ?? 0;
    const char = value[at] ?? '';
    if (kind === 0 || (kind === KEEP_SEPARATORS && SEPARATOR.test(char))) {
      out += char;
      starred = false;
    } else if (!starred) {
      out += MASKED_USERINFO;
      starred = true;
    }
  }
  return out;
}

/**
 * `new URL()` for text that starts with a scheme (after the blank space and control characters it drops), and
 * undefined otherwise without calling it: it throws on such text, and throwing is slow enough to matter in a long list.
 */
function readUrl(text: string): URL | undefined {
  let lead = 0;
  while (lead < text.length && text.charCodeAt(lead) <= 0x20) lead += 1;
  SCHEME_AFTER_LEAD.lastIndex = lead;
  if (!SCHEME_AFTER_LEAD.test(text)) return undefined;
  if (text.length > CACHED_TEXT_CHARS) return parsedUrl(text);
  if (!urlCache.has(text)) urlCache.set(text, parsedUrl(text));
  return urlCache.get(text);
}

const SCHEME_AFTER_LEAD = /[A-Za-z][A-Za-z0-9+.\-\t\n\r]*:/y;

/** Short texts already read in this call, so a long list that repeats one address reads it once; nothing here changes a URL it returns. */
const CACHED_TEXT_CHARS = 256;
let urlCache = new Map<string, URL | undefined>();

/** The schemes after which `new URL()` skips any run of slashes or backslashes, and ends the user part at a `\` too. */
const SPECIAL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

/** Marks the user part that `new URL()` reads in `text`, which starts at `offset` in the value. */
function markUrlUserPart(text: string, offset: number, mark: Mark): void {
  if (!text.includes('@')) return;
  const url = readUrl(text.trim());
  if (url === undefined || (url.username === '' && url.password === '')) return;
  const userPart = SPECIAL_SCHEMES.has(url.protocol) ? /^([^:]*:[/\\\t\n\r]*)[^/\\?#]*@/ : /^([^:]*:[/\t\n\r]*)[^/?#]*@/;
  const match = userPart.exec(text);
  if (match !== null) mark(offset + (match[1] ?? '').length, offset + match[0].length - 1, WHOLE);
}

/**
 * A scheme, or `//` (`new URL()` drops a line break inside `http\n://`), which may start an address anywhere in a
 * piece; so may `/\`, `\/` or `\\`, which a browser reads as `//`. A scheme starts only where a run of scheme
 * characters starts, so a long run with no `:` is read once, not once for each of its letters.
 */
const ADDRESS_START = /(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:|\/\/|(?<![/\\])(?:\/\\|\\[/\\])/g;
const SCHEME_AT_START = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const PROTOCOL_RELATIVE = /^(?:\/\/[^/\\]|(?=[/\\]*\\)[/\\]{2,}[^/\\])/;

/**
 * Where an address starts in the piece, or -1. A drive letter (`C:/work`) and a file path are not addresses, but `//`
 * and a host at the start of a piece is (`//h.example/?token=…`, `/\h.example/?token=…`, `\\server\share?x=…`), as a
 * browser or `curl` may read it.
 */
function addressStart(piece: string): number {
  if (looksLikePath(piece) && !PROTOCOL_RELATIVE.test(piece)) return -1;
  // After a drive letter, `//` and backslashes are the path's (`--dir=C:\\work\\a`), as with nothing in front; a scheme still counts.
  let afterDrive = false;
  // Only the drive path's own slashes are skipped: an address inside its query or fragment (`--dir=C:/a?next=//h/?t=…`) still counts.
  const queryAt = piece.search(/[?#]/);
  for (const match of piece.matchAll(ADDRESS_START)) {
    if (afterDrive && /^[/\\]/.test(match[0]) && (queryAt === -1 || match.index < queryAt)) continue;
    // A drive letter only when a single `/` or a `\\` follows it: `C://name` has a host for `new URL()`, so it stays an address.
    const isDrive = /^[A-Za-z]:$/.test(match[0]) && /^(?:\\|\/(?!\/[^/\\]))/.test(piece.slice(match.index + 2, match.index + 5));
    if (!isDrive) return match.index;
    afterDrive = true;
  }
  return -1;
}

/**
 * Whether the text is an address with a host. Text that cannot have a host (`http:?`, `x:/`, no scheme) is turned
 * away before `new URL()`, which throws on much of it and is slow when it does.
 */
function isAddressWithHost(text: string): boolean {
  const scheme = SCHEME_AT_START.exec(text)?.[0];
  if (scheme === undefined) return false;
  const rest = text.slice(scheme.length);
  const afterSlashes = SPECIAL_SCHEMES.has(scheme.toLowerCase()) ? rest.replace(/^[/\\]*/, '') : rest.startsWith('//') ? rest.slice(2) : '';
  if (afterSlashes === '' || /^[/\\?#]/.test(afterSlashes)) return false;
  return (readUrl(text)?.host ?? '') !== '';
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
 * The value cut into pieces at blank space and list separators, since `new URL()` reads later addresses in a list as
 * part of the first one's host or path. An address runs from its start over the pieces after it, since the cut can
 * fall inside it (`https://d.example/api;jsessionid=abc?token=…`, `https://h.example/?;token=…`), up to the next
 * address with a host that {@link startsNewAddress} accepts; the text in front of that address in its piece stays part
 * of this one. An address that follows a query or fragment with text in it is still in that query for a reader of the
 * whole value (`https://h/?a=1, https://y/cb;sig=…`), so its path is hidden too, and so is the path of every address
 * after it.
 */
function markPieces(value: string, mark: Mark): void {
  const parts = value.split(/([\s,;]+)/);
  const offsets: number[] = [];
  let offset = 0;
  for (const part of parts) {
    offsets.push(offset);
    offset += part.length;
  }
  for (let index = 0; index < parts.length; index += 2) markPiece(parts[index] ?? '', offsets[index] ?? 0, mark);
  let inQuery = false;
  for (let index = 0; index < parts.length; ) {
    const start = addressStart(parts[index] ?? '');
    if (start === -1) {
      index += 2;
      continue;
    }
    let tail = readTail(inQuery ? 'filled' : 'none', (parts[index] ?? '').slice(start));
    let end = index + 2;
    let next = -1;
    for (; end < parts.length; end += 2) {
      const piece = parts[end] ?? '';
      // The separator counts as query text, as `new URL()` reads it: `?; https://…` is a filled query, not a bare `?`.
      tail = readTail(tail, parts[end - 1] ?? '');
      next = addressStart(piece);
      if (next !== -1 && startsNewAddress(tail, piece, next, parts[end - 2] ?? '')) break;
      tail = readTail(tail, piece);
      next = -1;
    }
    const from = (offsets[index] ?? 0) + start;
    // Text in front of the next address is still this one's query (`?ids=1,2&next=https://…`), unless it is only a flag or a quote.
    const leadIsQuery = next > 0 && !FLAG_OR_QUOTE.test((parts[end] ?? '').slice(0, next));
    const to = end >= parts.length ? value.length : leadIsQuery ? (offsets[end] ?? value.length) + next : (offsets[end - 1] ?? value.length);
    markAddress(value.slice(from, to), from, mark);
    if (inQuery) markPath(value.slice(from, to), from, mark);
    inQuery = end < parts.length && readTail(tail, (parts[end] ?? '').slice(0, next)) === 'filled';
    index = end;
  }
}

/**
 * Whether the address at `next` in `piece` starts a new address rather than going on with the query read so far.
 * After a bare `?` or `#` it does not, as `new URL()` reads it. After a filled query it does only at the start of the
 * piece or behind a flag or a quote (`--url=`, `"`), so a `redirect_uri=https://…` inside the query stays part of it.
 */
function startsNewAddress(tail: TailState, piece: string, next: number, before: string): boolean {
  const lead = piece.slice(0, next);
  // The query may open in this piece, in front of the inner address (`a;b?redirect_uri=https://…`).
  const upToNext = readTail(tail, lead);
  if (upToNext.startsWith('bare') || !isAddressWithHost(piece.slice(next))) return false;
  if (upToNext !== 'filled' || next === 0) return true;
  return FLAG_OR_QUOTE.test(lead) || (lead === '=' && before.startsWith('--'));
}

const FLAG_OR_QUOTE = /^(?:--?[A-Za-z0-9][A-Za-z0-9_.-]*=)?["']*$/;

/** Marks the user part, query and fragment of one address, `text`, which starts at `offset` in the value. */
function markAddress(text: string, offset: number, mark: Mark): void {
  markUrlUserPart(text, offset, mark);
  const semicolon = SEMICOLON_SCHEME_AT_START.test(text) ? text.indexOf(';') : -1;
  if (semicolon !== -1) mark(offset + semicolon + 1, offset + text.length, KEEP_SEPARATORS);
  const at = text.search(/[?#]/);
  if (at === -1) return;
  const url = readUrl(text);
  // An unreadable address has no parsed query to ask, so only one with text other than separators and marks is hidden.
  if (url === undefined && /[^\s,;?#]/.test(text.slice(at + 1))) mark(offset + at + 1, offset + text.length, KEEP_SEPARATORS);
  else if (url !== undefined) markTail(text, offset, url, KEEP_SEPARATORS, mark);
}

/** The scheme, slashes and host of an address that {@link startsNewAddress} accepted, up to where its path starts. */
const UP_TO_PATH = /^[A-Za-z][A-Za-z0-9+.-]*:[/\\]*[^/\\?#]*\/?/;

/** Marks the path of one address, `text`, up to its first `?` or `#`: everything but its scheme, host and first `/`. */
function markPath(text: string, offset: number, mark: Mark): void {
  const kept = UP_TO_PATH.exec(text)?.[0].length ?? 0;
  const at = text.slice(kept).search(/[?#]/);
  mark(offset + kept, offset + (at === -1 ? text.length : kept + at), KEEP_SEPARATORS);
}

/**
 * Marks the query and fragment of `text`, which `new URL()` reads as `url`: from its first `?` or `#`, since the
 * scheme, user part and host cannot hold either. The query ends at the first `#` after it, and each part is hidden
 * only when `new URL()` reads it as not empty, so a bare `?` or `#` stays as written.
 */
function markTail(text: string, offset: number, url: URL, kind: Kind, mark: Mark): void {
  const at = text.search(/[?#]/);
  if (at === -1) return;
  const hashAt = text[at] === '#' ? at : text.indexOf('#', at);
  if (text[at] === '?' && url.search !== '') mark(offset + at + 1, offset + (hashAt === -1 ? text.length : hashAt), kind);
  if (hashAt !== -1 && url.hash !== '') mark(offset + hashAt + 1, offset + text.length, kind);
}

/** A file path (`/work/@acme/widget`, `./x`, `~/x`, `C:\\work\\@acme`) holds no user name or password. */
function looksLikePath(value: string): boolean {
  return /^(?:[/~]|\.{1,2}[/\\]|[A-Za-z]:[/\\])/.test(value);
}

/** A drive path behind a flag, a key or a quote (`--dir=C:/work/@acme`), read like one with nothing in front. */
const DRIVE_BEHIND_LEAD = /^(?:--?[A-Za-z0-9][A-Za-z0-9_.-]*=|[A-Za-z0-9_.-]+=)?["']*[A-Za-z]:[/\\]/;

/**
 * Marks the user part of one piece: as `new URL()` reads it when the piece is an address with a host; otherwise
 * everything before its last `@` when that text holds a `:` or `/` (`u:p@host`, `x:u:p#w@host`, `localhost:3000/a@b`),
 * keeping a scheme written with `//` before it (`jdbc:mysql://`) or a leading `\/` or `\\`, so a value shown once reads
 * the same when masked again. The last `@` counts even after a `?` or `#`, since a password can hold either. An email address
 * (`bot@acme-widgets.example`) has neither a `:` nor a `/` before its `@` and is kept.
 */
function markPiece(piece: string, offset: number, mark: Mark): void {
  if (!piece.includes('@') || !/[:/]/.test(piece) || looksLikePath(piece)) return;
  // Text in front of the address (`--url=`, a quote) is kept, so the address is read from its own start; text with an `@` in it may be the rest of a user part cut by the split.
  const found = addressStart(piece);
  if (found === -1 && DRIVE_BEHIND_LEAD.test(piece)) return;
  const start = found > 0 && !piece.slice(0, found).includes('@') ? found : 0;
  const address = piece.slice(start);
  const url = readUrl(address);
  if (url !== undefined && url.host !== '') {
    markUrlUserPart(address, offset + start, mark);
    return;
  }
  const lastAt = address.lastIndexOf('@');
  const before = address.slice(0, lastAt);
  if (lastAt === -1 || !/[:/]/.test(before)) return;
  const scheme = /^(?:(?:[A-Za-z][A-Za-z0-9+.-]*:)+[/\\]{2,}|[/\\]{2,})/.exec(before)?.[0] ?? '';
  mark(offset + start + scheme.length, offset + start + lastAt, WHOLE);
}
