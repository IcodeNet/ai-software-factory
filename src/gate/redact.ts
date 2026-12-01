import { redactText as redactHookText, REDACTION_MARK } from '../hooks/redact';

/** Key names whose whole value is dropped. Matched after removing `_` and `-` and lower-casing. */
const SECRET_KEY = /(secret|token|password|passwd|passphrase|apikey|authorization|cookie|credential|privatekey|signature|session|email)/;

/** Shapes the hook redactor does not cover: credentials inside URLs and signed web tokens. */
const EXTRA_TEXT_RULES: readonly RegExp[] = [/(?<=[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/g, /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g];

const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 200;
const MAX_STRING_CHARS = 20_000;

/** Gate text is read by a human, so it is masked but, unlike run events, not cut to a few hundred characters. */
export function redactGateText(text: string): string {
  const masked = redactHookText(EXTRA_TEXT_RULES.reduce((current, rule) => current.replace(rule, REDACTION_MARK), text));
  return masked.length > MAX_STRING_CHARS ? `${masked.slice(0, MAX_STRING_CHARS)}…` : masked;
}

function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key.replace(/[_-]/g, '').toLowerCase());
}

function redactValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return redactGateText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (depth >= MAX_DEPTH) return REDACTION_MARK;
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY_ITEMS).map((item: unknown) => redactValue(item, depth + 1) ?? null);
  if (typeof value === 'object') {
    const kept = Object.entries(value).filter(([, inner]) => inner !== undefined);
    return Object.fromEntries(kept.map(([key, inner]) => [key, isSecretKey(key) ? REDACTION_MARK : redactValue(inner, depth + 1)]));
  }
  return undefined;
}

/** Runs on every payload and resume snapshot before it is written. Functions, symbols and bigints are dropped. */
export function redactGatePayload<T>(payload: T): T {
  return redactValue(payload, 0) as T;
}
