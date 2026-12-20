import { REDACTED, redactText } from '../events/redact';

/** Everything between `://` and an `@` before the host: `user:password@`, or a bare `token@`. */
const URL_USERINFO_PART = /(?<=:\/\/)[^/?#\s@]*@/g;

/** An HTTP credential after its scheme word, as in an echoed `Authorization: Bearer <token>` header. */
const AUTH_SCHEME_CREDENTIAL = /\b(Bearer|Basic|Token)\s+[^\s,;"']+/gi;

/**
 * Setting values shorter than this are left in an SDK error line: they are switches and small numbers such as `0`,
 * `1` or `60`, which hold no secret, and masking them would hide every such digit in the line.
 */
const MIN_MASKED_SETTING_CHARS = 4;

/** The address with any `user:password@` part left out, so it can be shown in a message. */
export function withoutUserinfo(address: string): string {
  return address.replace(URL_USERINFO_PART, '');
}

/** Masks every exact copy of each value, longest first, so a value that holds a shorter one is masked whole. */
function maskValues(text: string, values: readonly string[]): string {
  return [...values].sort((a, b) => b.length - a.length).reduce((current, value) => current.split(value).join(REDACTED), text);
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

/**
 * The `error` text from a gateway answer, made safe to put in a tool result: on one line, with the read token, any
 * credential after `Bearer`, `Basic` or `Token`, and the shapes `redactText` knows (token prefixes, `user:password@`,
 * `NAME=secret`) masked. A gateway that echoes the request headers back therefore cannot show the token to the chat app.
 */
export function safeGatewayError(text: string, token: string): string {
  return redactText(oneLine(maskValues(text, [token])).replace(AUTH_SCHEME_CREDENTIAL, `$1 ${REDACTED}`));
}

/**
 * One plain stderr line for an error the MCP library raises outside a request, such as a message on stdin it cannot
 * parse. Every setting value (`settingValues`, which holds the read token) is masked, as are the shapes `redactText` knows.
 */
export function sdkErrorLine(error: Error, settingValues: readonly (string | undefined)[]): string {
  const values = settingValues.map((value) => value?.trim() ?? '').filter((value) => value.length >= MIN_MASKED_SETTING_CHARS);
  const message = redactText(oneLine(maskValues(error.message, values)).replace(AUTH_SCHEME_CREDENTIAL, `$1 ${REDACTED}`));
  return `factory mcp: the MCP library reported an error outside a request (${oneLine(error.name)}): ${message === '' ? 'no message' : message}`;
}
