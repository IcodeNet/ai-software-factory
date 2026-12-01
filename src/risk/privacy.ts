import { redactText as redactEventText, REDACTED } from '../events/redact';
import { redactGateText } from '../gate/redact';

/**
 * Phone numbers: 10 to 15 digits with optional `+`, spaces, dots, dashes or brackets between them. A colon on
 * either side stops the match, so a date with a time (`2026-10-01 09:30`) is not taken for a number.
 */
const PHONE = /(?<![\w:+])\+?\(?\d(?:[\s().-]{0,2}\d){9,14}(?![\w:])/g;

export function maskPhoneNumbers(text: string): string {
  return text.replace(PHONE, REDACTED);
}

/**
 * Masks a signal before it is stored, shown or sent to a model. The gate rules cover credentials and keys, the
 * run-event rules cover tokens and emails and cap the length, so what is kept is only a short excerpt.
 */
export function maskSignalText(text: string): string {
  return redactEventText(maskPhoneNumbers(redactGateText(text)));
}
