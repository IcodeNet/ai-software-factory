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
 * `http:user:password@host` without `//` counts. An address with no host part, or one that does not parse, is not
 * shown at all ({@link UNPARSED_ADDRESS}), because there is no safe way to tell its user part from the rest.
 */
export function withoutUserinfo(address: string): string {
  const written = address.trim();
  const url = parsedUrl(written);
  if (url === undefined || url.host === '') return UNPARSED_ADDRESS;
  const bare = bareHost(url, written);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  return hrefAsWritten(url, bare);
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

/** `href`, without the `/` it adds after a bare host when the person did not write one, so the address reads as given. */
export const hrefAsWritten = (url: URL, bare: boolean): string => (bare ? url.href.slice(0, -1) : url.href);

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
