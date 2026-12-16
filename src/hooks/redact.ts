import { KEYWORD_SECRET_PATTERNS } from '../adapters/decision/keyword';
import {
  ASSIGNMENT_RULES,
  EMAIL_ADDRESS,
  isPlainAssignmentValue,
  KNOWN_TOKEN_RULES,
  maskSkKey,
  MAX_INPUT_CHARS,
  PRIVATE_KEY_BLOCK,
  REDACTED,
  SIGNED_WEB_TOKEN,
  SK_KEY,
  URL_USERINFO,
} from '../events/redact';
import type { RedactedWorkEvent, WorkEvent } from '../ports/work-event';

export const REDACTION_MARK = REDACTED;

/** The review gate's token list (`src/adapters/decision/keyword.ts`), kept as well so this redactor never masks less than that check blocks. */
const REVIEW_GATE_TOKENS = new RegExp(KEYWORD_SECRET_PATTERNS.source, 'g');

/** A bearer or basic credential of 20+ characters. Longer than the run-event rule's 8, so ordinary words after `basic` stay readable in stored text. */
const AUTH_SCHEME_TOKEN = /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{20,}/gi;

/** Keeps the setting name and its `=` or `:` so a reader can still see what was hidden. A name never holds `=` or `:`, so the first one ends it. */
function keepSettingName(match: string): string {
  if (isPlainAssignmentValue(match)) return match;
  return match.replace(/^([^:=]*[:=]\s*)[\s\S]*$/, `$1${REDACTION_MARK}`);
}

/**
 * Masks text with the shared rules from `src/events/redact.ts` (ADR 0021): private key blocks, credentials in web
 * addresses, `NAME=value` settings whose name ends in a secret word (with any prefix: `VCS_TOKEN=`, `TRACKER_PAT:`),
 * known token shapes with or without a digit, signed web tokens and email addresses. Unlike run events, a setting
 * keeps its name (`VCS_TOKEN=[redacted]`), and the generic long-random-string and web-address path rules are not
 * applied, because this text is stored and read back: ids, commit hashes and dedupe fingerprints must survive.
 * Text beyond 64 KB is cut (marked `…`) before the rules run, so a hostile string cannot make them slow.
 */
export function redactText(text: string): string {
  const cut = text.length > MAX_INPUT_CHARS;
  const masked = maskWhole(cut ? text.slice(0, MAX_INPUT_CHARS) : text);
  return cut ? `${masked}…` : masked;
}

/** The rules over the whole text, with no cut. Every rule reads the text a bounded number of times, so this stays fast on large input. */
function maskWhole(text: string): string {
  let masked = text.replace(SK_KEY, maskSkKey).replace(PRIVATE_KEY_BLOCK, REDACTION_MARK).replace(URL_USERINFO, REDACTION_MARK);
  masked = ASSIGNMENT_RULES.reduce((current, rule) => current.replace(rule, keepSettingName), masked);
  return [...KNOWN_TOKEN_RULES, REVIEW_GATE_TOKENS, AUTH_SCHEME_TOKEN, SIGNED_WEB_TOKEN, EMAIL_ADDRESS].reduce((current, rule) => current.replace(rule, REDACTION_MARK), masked);
}

/** A `diff --git a/… b/…` header line: the changed path a hook such as protected-paths reads. */
const DIFF_HEADER = /^(diff --git [^\n]*)$/m;

/**
 * Masks a diff for hooks. Never cut, and the `diff --git` header lines are kept as they are, so a hook that reads
 * the changed paths (protected-paths) sees every one of them, however long the diff and whatever a path looks like.
 * Each file's part is masked on its own, so a private key with no end line is masked only to the next file.
 */
export function redactDiff(diff: string): string {
  return diff
    .split(DIFF_HEADER)
    .map((part, index) => (index % 2 === 1 ? part : maskWhole(part)))
    .join('');
}

/** Drops `raw` and masks free text; the result is frozen so a hook cannot change the run's copy. */
export function redactWorkEvent(event: WorkEvent): Readonly<RedactedWorkEvent> {
  const { raw: _raw, ...rest } = event;
  const links = Object.freeze(rest.links.map((link) => Object.freeze({ ...link })));
  return Object.freeze({ ...rest, title: redactText(rest.title), body: redactText(rest.body), links: links as RedactedWorkEvent['links'], redacted: true as const });
}
