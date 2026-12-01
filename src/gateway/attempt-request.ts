import { clampMaxAttempts } from './engine';

/** A line of its own, so a sentence that merely mentions attempts never counts. */
const ATTEMPT_LINE = /^[ \t]*(?:[-*][ \t]+)?max(?:imum)? attempts[ \t]*[:=][ \t]*(\d{1,3})[ \t]*$/im;

/**
 * Attempts for one ticket. The ticket text may ask for fewer; it can never raise the number above the deployment's
 * setting or the hard cap, because ticket text is untrusted. A line that is not a whole number of one or more is ignored.
 */
export function attemptsForTicket(configured: number, ...ticketText: readonly string[]): number {
  const allowed = clampMaxAttempts(configured);
  for (const text of ticketText) {
    const requested = Number(ATTEMPT_LINE.exec(text)?.[1]);
    if (Number.isInteger(requested) && requested >= 1) return Math.min(requested, allowed);
  }
  return allowed;
}
