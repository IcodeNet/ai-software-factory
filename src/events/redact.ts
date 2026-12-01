import { MAX_RUN_EVENT_PAYLOAD_BYTES, type RunEventPayload } from '../ports/run-event';

export const REDACTED = '[redacted]';

/** Key names whose values are dropped whole, whatever they hold. Matched after removing `_` and `-` and lower-casing. */
const SECRET_KEY = /(secret|token|password|passwd|passphrase|apikey|authorization|auth|cookie|credential|privatekey|signature|session|email)/;

/** Patterns inside free text. Order matters: the specific shapes run before the generic long-token rule. */
const TEXT_RULES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(?<=[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/g,
  /\b(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
  /\b[A-Za-z][A-Za-z0-9_-]{1,10}_[A-Za-z0-9]{16,}\b/g,
  /\b(?:secret|token|password|passwd|api[_-]?key|access[_-]?key)\s*[:=]\s*\S+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}/g,
];

const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_STRING_CHARS = 500;

function normaliseKey(key: string): string {
  return key.replace(/[_-]/g, '').toLowerCase();
}

export function redactText(text: string): string {
  const masked = TEXT_RULES.reduce((current, rule) => current.replace(rule, REDACTED), text);
  return masked.length > MAX_STRING_CHARS ? `${masked.slice(0, MAX_STRING_CHARS)}…` : masked;
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (depth >= MAX_DEPTH) return REDACTED;
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY_ITEMS).map((item) => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, SECRET_KEY.test(normaliseKey(key)) ? REDACTED : redactValue(inner, depth + 1)]));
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
