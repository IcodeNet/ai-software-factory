import { KEYWORD_SECRET_PATTERNS } from '../adapters/decision/keyword';
import type { RedactedWorkEvent, WorkEvent } from '../ports/work-event';

export const REDACTION_MARK = '[redacted]';

/** Token shapes come from the review gate's list, so both checks change together. Global flags so every match is replaced. */
const WHOLE_MATCH_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  new RegExp(KEYWORD_SECRET_PATTERNS.source, 'g'),
  /\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

/** Keeps the key of a `key=value` pair so a reader can still see what was hidden. */
const ASSIGNMENT_PATTERN = /\b(api[_-]?key|secret|token|password|passwd)(\s*[:=]\s*)\S+/gi;

export function redactText(text: string): string {
  const withoutAssignments = text.replace(ASSIGNMENT_PATTERN, `$1$2${REDACTION_MARK}`);
  return WHOLE_MATCH_PATTERNS.reduce((current, pattern) => current.replace(pattern, REDACTION_MARK), withoutAssignments);
}

/** Drops `raw` and masks free text; the result is frozen so a hook cannot change the run's copy. */
export function redactWorkEvent(event: WorkEvent): Readonly<RedactedWorkEvent> {
  const { raw: _raw, ...rest } = event;
  const links = Object.freeze(rest.links.map((link) => Object.freeze({ ...link })));
  return Object.freeze({ ...rest, title: redactText(rest.title), body: redactText(rest.body), links: links as RedactedWorkEvent['links'], redacted: true as const });
}
