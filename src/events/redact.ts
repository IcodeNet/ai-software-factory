import { MAX_RUN_EVENT_PAYLOAD_BYTES, type RunEventPayload } from '../ports/run-event';

export const REDACTED = '[redacted]';

/** Key names whose values are dropped whole, whatever they hold. Matched after removing `_` and `-` and lower-casing. */
const SECRET_KEY = /(secret|token|password|passwd|passphrase|apikey|authorization|auth|cookie|credential|privatekey|signature|session|email)/;

/**
 * Known vendor token shapes, masked whether or not they hold a digit. Some match what the secret-scan hook
 * (`.agents/hooks/secret-scan.sh`) and the review gate (`src/adapters/decision/keyword.ts`) block in commits
 * (`sk-ant-`, `ghp_`, `github_pat_`, `xox?-`, `AKIA`); the rest are masked here only: bare `sk-` and `sk-proj-` keys
 * (with a long tail holding an upper-case letter or a digit, so `sk-learn-model-selection` stays), the other GitHub
 * token prefixes, `ASIA` temporary keys and Azure DevOps personal access tokens (PATs), in the older 52-character
 * lower-case form and the newer 84-character form with `AZDO` in it.
 */
export const KNOWN_TOKEN_RULES: readonly RegExp[] = [
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\b[A-Za-z0-9]{76}AZDO[A-Za-z0-9]{4}\b/g,
  /\b[a-z2-7]{52}\b/g,
];

/** Bare `sk-` and `sk-proj-` keys. The upper-case-or-digit test runs in `maskSkKey`, not in a look-ahead, so a long input is read once. */
export const SK_KEY = /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/g;

export function maskSkKey(match: string): string {
  return /[A-Z0-9]/.test(match.replace(/^sk-(?:proj-)?/, '')) ? REDACTED : match;
}

/** Words that end a setting's name when its value is a secret, in any case, with or without a prefix such as `VCS_` or `client-`. */
const SECRET_NAME = 'secret|token|password|passwd|passphrase|api[_-]?key|access[_-]?key|private[_-]?key';

/**
 * `NAME=value` and `NAME: value` where NAME names a secret. The first rule takes `VCS_TOKEN=`, `webhook_secret:`,
 * `MODEL_LOW_API_KEY=` and the bare words. The second takes upper-case setting names that end in `_KEY`, `_PAT` or
 * `_CREDENTIAL(S)`, such as `TRACKER_PAT=`; it is case-sensitive so ordinary words like `monkey:` or `sort_key=` stay.
 */
export const ASSIGNMENT_RULES: readonly RegExp[] = [
  new RegExp(`\\b(?:[A-Za-z0-9]+[_-]){0,6}(?:${SECRET_NAME})["']?\\s*[:=]\\s*\\S+`, 'gi'),
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+){0,6}_(?:KEY|PAT|CREDENTIALS?)["']?\s*[:=]\s*\S+/g,
];

/** A private key block, up to its end line or, when the end line is missing (a cut log), to the end of the text. */
export const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;

/** The `user:password@` part of a web address. */
export const URL_USERINFO = /(?<=[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/g;

/** A signed web token (JWT): three base64url parts, the first starting `eyJ`. */
export const SIGNED_WEB_TOKEN = /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g;

/**
 * An email address. The match starts only where a run of address characters starts (the look-behind), so it takes the
 * whole local part, however long, and a hostile run with no `@` is read once, not once per character.
 */
export const EMAIL_ADDRESS = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/**
 * Values after `NAME=` or `NAME:` that are plainly not a secret: a shell command substitution closed in the same word (`$(read-vcs-token)`)
 * or a common bare word, as in prose such as `WEBHOOK_SECRET: is required` or `set VCS_TOKEN= your token`.
 * Kept short on purpose: a value outside this list is masked.
 */
const PLAIN_ASSIGNMENT_WORDS = new Set([
  'a', 'an', 'and', 'are', 'be', 'empty', 'from', 'here', 'in', 'is', 'missing', 'must', 'needed', 'not', 'of', 'optional', 'or',
  'required', 'see', 'set', 'should', 'the', 'this', 'to', 'unset', 'was', 'when', 'your',
]);

/** True when the value of a `NAME=value` match is a command substitution or a common bare word, so it is left as it is. */
export function isPlainAssignmentValue(match: string): boolean {
  const value = match.replace(/^[^:=]*[:=]\s*/, '').replace(/^["']/, '').replace(/["'.,;:!?]+$/, '');
  return /^\$\([^()\s]*\)$/.test(value) || PLAIN_ASSIGNMENT_WORDS.has(value.toLowerCase());
}

function maskAssignment(match: string): string {
  return isPlainAssignmentValue(match) ? match : REDACTED;
}

/** Patterns inside free text. Order matters: the specific shapes run before the generic long-token rule. */
const TEXT_RULES: readonly RegExp[] = [
  PRIVATE_KEY_BLOCK,
  URL_USERINFO,
  ...ASSIGNMENT_RULES,
  ...KNOWN_TOKEN_RULES,
  /\b(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  SIGNED_WEB_TOKEN,
  /\b[A-Za-z][A-Za-z0-9_-]{1,10}_[A-Za-z0-9]{16,}\b/g,
  EMAIL_ADDRESS,
];

/**
 * Long random strings (32+ characters with a letter and a digit), such as keys with no known prefix. Runs last.
 * The letter-and-digit test is done on the whole match in `maskLongToken`, not with look-aheads, so a long input is read once.
 */
const LONG_TOKEN = /\b[A-Za-z0-9+/_-]{32,}={0,2}/g;

/** A web address up to its query (`?`) or fragment (`#`): group 1 is scheme and host, group 2 the path. */
const WEB_ADDRESS_PATH = /\b([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/[^\s/?#]*)([^\s?#]*)/g;

/**
 * Ordinary path words that stay readable: lower-case words with dashes (`ai-software-factory`, `2026-12-15-notes`) and CamelCase names (`IcodeNet`)
 * whose every capital starts a word of 3 or more letters. Random mixed case (`MmCcsvzwgLqd…`) has short humps, so it does not pass as a name.
 */
const PATH_SLUG = /^(?:[a-z]+|[a-z0-9]{1,12}(?:-[a-z0-9]{1,12})+)$/;
const PATH_CAMEL = /^(?:[A-Z][a-z]{2,}|[a-z]{2,})(?:[A-Z][a-z]{2,})*$/;

/** Shortest run of random-looking path parts that is masked: a webhook secret is 24 characters or more. */
const MIN_RANDOM_PATH_RUN = 20;

/** A path part that looks random: key characters only, at least two of upper case, lower case and digits, and not a slug or a CamelCase name. */
function looksRandom(part: string): boolean {
  if (!/^[A-Za-z0-9+_=-]+$/.test(part) || PATH_SLUG.test(part) || PATH_CAMEL.test(part)) return false;
  const kinds = [/[A-Z]/, /[a-z]/, /\d/].filter((kind) => kind.test(part)).length;
  return kinds >= 2;
}

/** Key characters only (base64 and base64url), or an empty part from `//`. */
const KEY_CHARS = /^[A-Za-z0-9+_=-]*$/;

/**
 * Masks a web address path part by part, so `github.com/org/repo/pull/25` stays readable. Random-looking parts form
 * the core of a run, and parts made of key characters between two of them join it whatever they look like (a base64
 * key split by `/` can have a piece like `r`, `oo` or `Abcde`). When the core is 20 characters or more, the run is
 * masked together with every neighbouring part made of key characters, since a piece of the key can look like a word.
 * So a webhook secret (`services/T0001/B0002/<secret>`) or a base64 key with `/` in it is hidden, and the path words
 * around it (`keys`, `webhooks`) go with it; a path with no random-looking core is left alone.
 */
function maskPath(path: string): string {
  const parts = path.split('/');
  const strong = parts.map(looksRandom);
  // An empty part inside the path comes from `//` in a key; the empty first and last parts are the path's own slashes.
  const keyish = parts.map((part, at) => KEY_CHARS.test(part) && (part.length > 0 || (at > 0 && at < parts.length - 1)));
  const masked: boolean[] = Array.from({ length: parts.length }, () => false);
  let index = 0;
  while (index < parts.length) {
    if (!strong[index]) {
      index += 1;
      continue;
    }
    let end = index;
    let next = index + 1;
    while (next < parts.length) {
      let gap = next;
      while (gap < parts.length && keyish[gap] && !strong[gap]) gap += 1;
      if (gap >= parts.length || !strong[gap]) break;
      end = gap;
      next = gap + 1;
    }
    if (parts.slice(index, end + 1).join('/').length >= MIN_RANDOM_PATH_RUN) {
      let start = index;
      while (start > 0 && keyish[start - 1]) start -= 1;
      while (end + 1 < parts.length && keyish[end + 1]) end += 1;
      masked.fill(true, start, end + 1);
    }
    index = end + 1;
  }
  const out: string[] = [];
  parts.forEach((part, at) => {
    if (!masked[at]) out.push(part);
    else if (at === 0 || !masked[at - 1]) out.push(REDACTED);
  });
  return out.join('/');
}

/** True when the match sits in a web address path: after `://` in the same word, and before any `?` or `#`. */
function inWebAddressPath(offset: number, whole: string): boolean {
  const wordStart = Math.max(whole.lastIndexOf(' ', offset), whole.lastIndexOf('\n', offset), whole.lastIndexOf('\t', offset)) + 1;
  const before = whole.slice(wordStart, offset);
  const scheme = before.indexOf('://');
  return scheme >= 0 && !/[?#]/.test(before.slice(scheme));
}

/** A long random run is masked whole, as before, except in a web address path, where it is masked part by part. Query strings and fragments are masked whole. */
function maskLongToken(match: string, offset: number, whole: string): string {
  if (!/\d/.test(match) || !/[A-Za-z]/.test(match)) return match;
  return match.includes('/') && inWebAddressPath(offset, whole) ? maskPath(match) : REDACTED;
}

/** Input beyond this many characters is dropped before the rules run, so a huge string cannot make them slow. Output is cut far shorter anyway. */
export const MAX_INPUT_CHARS = 65_536;

const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING_CHARS = 500;

/** Key names that end in a personal access token marker (`TRACKER_PAT`, `vcs-pat`, `boardsPat`). Kept apart so `path` and `patch` are not caught. */
export const PAT_KEY: readonly RegExp[] = [/(?:^|[_-])pat$/i, /[a-z0-9]Pat$/];

function normaliseKey(key: string): string {
  return key.replace(/[_-]/g, '').toLowerCase();
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(normaliseKey(key)) || PAT_KEY.some((rule) => rule.test(key));
}

export function redactText(text: string): string {
  const bounded = text.length > MAX_INPUT_CHARS ? text.slice(0, MAX_INPUT_CHARS) : text;
  // Web address paths go first, so no other rule can mask part of a path piece and leave the rest of it visible.
  const pathsMasked = bounded.replace(WEB_ADDRESS_PATH, (_match, start: string, path: string) => `${start}${maskPath(path)}`).replace(SK_KEY, maskSkKey);
  const masked = TEXT_RULES.reduce((current, rule) => (ASSIGNMENT_RULES.includes(rule) ? current.replace(rule, maskAssignment) : current.replace(rule, REDACTED)), pathsMasked).replace(LONG_TOKEN, maskLongToken);
  return masked.length > MAX_STRING_CHARS ? `${masked.slice(0, MAX_STRING_CHARS)}…` : masked;
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, isSecretKey(key) ? REDACTED : redactValue(inner, depth + 1)]));
  }
  return undefined;
}

/**
 * Masks secrets, tokens and email addresses, then caps the size. Runs before anything is stored or streamed.
 * Functions, symbols and bigints are dropped; deep nesting is cut off rather than walked.
 */
export function redactPayload(payload: RunEventPayload | undefined): RunEventPayload {
  if (payload === undefined) return {};
  const redacted = redactValue(payload, 0);
  const safe: RunEventPayload = typeof redacted === 'object' && redacted !== null && !Array.isArray(redacted) ? Object.fromEntries(Object.entries(redacted)) : {};
  const bytes = Buffer.byteLength(JSON.stringify(safe), 'utf8');
  return bytes > MAX_RUN_EVENT_PAYLOAD_BYTES ? { truncated: true, originalBytes: bytes } : safe;
}
