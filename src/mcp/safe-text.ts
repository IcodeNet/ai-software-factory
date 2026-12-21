import { REDACTED, redactText } from '../events/redact';

/** An HTTP credential after its scheme word, as in an echoed `Authorization: Bearer <token>` header. */
const AUTH_SCHEME_CREDENTIAL = /\b(Bearer|Basic|Token)\s+[^\s,;"']+/gi;

/**
 * Setting values shorter than this are left in an SDK error line: they are switches and small numbers such as `0`,
 * `1` or `60`, which hold no secret, and masking them would hide every such digit in the line. The read token is
 * masked whatever its length.
 */
const MIN_MASKED_SETTING_CHARS = 4;

/** What a message says in place of an address that does not parse as a URL, since its parts cannot be told apart. */
export const UNPARSED_ADDRESS = 'an address that is not a valid URL (not shown)';

/**
 * The address with any user name, password, query (`?…`) and fragment (`#…`) left out, so it can be shown in a
 * message: a token written as `?token=…` is not shown either. It is read the way a browser reads it (the WHATWG URL
 * rules behind `new URL()`, which `isLoopbackUrl` uses too): the user part ends at the last `@` before the host, and
 * `http:user:password@host` without `//` counts. A second address packed into the path (`http://ok/x http://u:p@c`)
 * has its user part shown as `***` too ({@link maskLeftovers}). An address with no host part, or one that does not
 * parse, is not shown at all ({@link UNPARSED_ADDRESS}), because there is no safe way to tell its user part from the
 * rest.
 */
export function withoutUserinfo(address: string): string {
  const written = address.trim();
  const url = parsedUrl(written);
  if (url === undefined || url.host === '') return UNPARSED_ADDRESS;
  const bare = bareHostOnceTailCleared(url, written);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  const shown = hrefAsWritten(url, bare);
  return shown.includes('@') ? maskLeftovers(shown) : shown;
}

/** The address parsed by the WHATWG URL rules, or undefined when it does not parse. */
export function parsedUrl(written: string): URL | undefined {
  try {
    return new URL(written);
  } catch {
    return undefined;
  }
}

/** Whether the person wrote the host with nothing after it, so the `/` that `href` adds should be left off. Read it before changing the URL. */
export const bareHost = (url: URL, written: string): boolean => url.pathname === '/' && url.search === '' && url.hash === '' && !written.endsWith('/');

/**
 * {@link bareHost} for a URL whose query and fragment are about to be cleared: only the text before the first `?` or
 * `#` counts, so `http://127.0.0.1:3000#frag` is shown as `http://127.0.0.1:3000`. Read it before changing the URL.
 */
const bareHostOnceTailCleared = (url: URL, written: string): boolean => url.pathname === '/' && !(written.split(/[?#]/, 1)[0] ?? '').endsWith('/');

/**
 * `href`, without the `/` it adds after a bare host when the person did not write one, so the address reads as given.
 * `bare` must come from {@link bareHost} (or, when the query and fragment are cleared first, from the same check on
 * the text before them), read before the URL is changed: any other `true` cuts the last character of an address
 * that has a query or fragment.
 */
export const hrefAsWritten = (url: URL, bare: boolean): string => (bare ? url.href.slice(0, -1) : url.href);

/** What a user name and password are shown as. */
export const MASKED_USERINFO = '***';

/**
 * The user part of any address left in the text shown as `***`: an address packed into another's path, or a password
 * cut in two when a list was split. Everything from a `//` to the last `@` before the next `/` is masked, across blank
 * space, and so is the user part of an address written with any other run of slashes or backslashes (`http:u:p@host`,
 * `http:/u:p@host`, `http:\\\u:p@host`). `***@` stays as it is. This can hide more than the user part, which is safe.
 */
export function maskLeftovers(text: string): string {
  return maskAfterSchemes(text.replace(/\/\/[^/]*@/g, `//${MASKED_USERINFO}@`));
}

/** A scheme that a setting address can use, with the run of slashes or backslashes after it, of any length. */
const URL_SCHEME_PREFIX =
  /(?:jdbc:)?(?:https?|wss?|s?ftps?|ssh|git|postgres(?:ql)?|mysql|mssql|sqlserver|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?|ldaps?|nats|kafka):[/\\]*/gi;

/**
 * Masks the user part after each scheme (`http:u:p@host`, `http:\\\u:p@host`, any number of slashes or backslashes,
 * any length): everything from the end of the slashes to the last `@` before the next `/` or `\`. The scheme may sit
 * inside a longer word (`xhttp:`), which can hide more than needed and is safe.
 */
function maskAfterSchemes(text: string): string {
  let out = '';
  let from = 0;
  for (const [start, end] of schemeUserParts(text)) {
    out += `${text.slice(from, start)}${MASKED_USERINFO}`;
    from = end;
  }
  return out + text.slice(from);
}

/**
 * Where {@link maskAfterSchemes} hides text: `[start, end)` from the end of each scheme's slashes to the last `@`
 * before the next `/` or `\`, in order and not overlapping. One pass from left to right, so a long value stays fast
 * however many scheme names it holds.
 */
export function schemeUserParts(text: string): Array<[number, number]> {
  const starts = [...text.matchAll(URL_SCHEME_PREFIX)].map((match) => match.index + match[0].length);
  const ranges: Array<[number, number]> = [];
  if (starts.length === 0) return ranges;
  let next = 0;
  let open = -1;
  let lastAt = -1;
  const close = (): void => {
    if (open !== -1 && lastAt > open) ranges.push([open, lastAt]);
    open = -1;
    lastAt = -1;
  };
  for (let index = 0; index <= text.length; index += 1) {
    if (next < starts.length && starts[next] === index) {
      close();
      open = index;
      while ((starts[next] ?? Number.POSITIVE_INFINITY) <= index) next += 1;
    }
    const char = text[index];
    if (index === text.length || char === '/' || char === '\\') close();
    else if (char === '@' && open !== -1) lastAt = index;
  }
  return ranges;
}

/** The address in double quotes with its user part left out, or {@link UNPARSED_ADDRESS} (unquoted) when it does not parse. */
export function quotedAddress(address: string): string {
  const shown = withoutUserinfo(address);
  return shown === UNPARSED_ADDRESS ? shown : `"${shown}"`;
}

/**
 * Masks every copy of every value. Each match is found first, overlapping and touching matches are merged, and each
 * merged stretch becomes one `[redacted]`, so a value that shares characters with another (a gateway address ending
 * in `3000` and a token starting `3000-`) is still masked whole.
 */
function maskValues(text: string, values: readonly string[]): string {
  const ranges: Array<[number, number]> = [];
  for (const value of new Set(values)) {
    if (value === '') continue;
    for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + 1)) ranges.push([at, at + value.length]);
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  let out = '';
  let from = 0;
  for (const [start, end] of merged) {
    out += text.slice(from, start) + REDACTED;
    from = end;
  }
  return out + text.slice(from);
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Masks the values, then credentials after a scheme word, then the shapes `redactText` knows, and puts it on one line. */
const maskAll = (text: string, values: readonly string[]): string => redactText(oneLine(maskValues(text, values)).replace(AUTH_SCHEME_CREDENTIAL, `$1 ${REDACTED}`));

/**
 * The `error` text from a gateway answer, made safe to put in a tool result: on one line, with the read token, any
 * credential after `Bearer`, `Basic` or `Token`, and the shapes `redactText` knows (token prefixes, `user:password@`,
 * `NAME=secret`) masked. A gateway that echoes the request headers back therefore cannot show the token to the chat app.
 */
export function safeGatewayError(text: string, token: string): string {
  return maskAll(text, [token]);
}

/** Text from a field that may not be a string, or whose `toString` may throw: never throws, never returns undefined. */
function fieldText(read: () => unknown): string {
  try {
    const value = read();
    return typeof value === 'string' ? value : String(value ?? '');
  } catch {
    return '';
  }
}

/**
 * One plain stderr line for an error the MCP library raises outside a request, such as a message on stdin it cannot
 * parse. The read token (`readToken`) is masked whatever its length; the other setting values (`settingValues`) are
 * masked when they have at least four characters. The error's name and message are both masked, as are the shapes
 * `redactText` knows. It never throws, whatever the library passes as `error`.
 */
export function sdkErrorLine(error: unknown, settingValues: readonly (string | undefined)[], readToken?: string): string {
  const token = readToken?.trim() ?? '';
  const values = settingValues.map((value) => value?.trim() ?? '').filter((value) => value.length >= MIN_MASKED_SETTING_CHARS);
  const all = token === '' ? values : [token, ...values];
  const raw = typeof error === 'string' ? { name: 'Error', message: error } : error;
  const name = maskAll(fieldText(() => (raw as { name?: unknown } | null | undefined)?.name), all);
  const message = maskAll(fieldText(() => (raw as { message?: unknown } | null | undefined)?.message), all);
  return `factory mcp: the MCP library reported an error outside a request (${name === '' ? 'Error' : name}): ${message === '' ? 'no message' : message}`;
}
