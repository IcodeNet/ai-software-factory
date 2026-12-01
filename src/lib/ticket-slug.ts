import { createHash } from 'node:crypto';

const PLAIN_SLUG = /^[a-z0-9][a-z0-9._-]*$/;
const HASH_CHARS = 8;

function isPlain(slug: string): boolean {
  return PLAIN_SLUG.test(slug) && !slug.includes('..') && !slug.endsWith('.') && !slug.endsWith('.lock');
}

/**
 * A ticket id as a name that is safe for a git branch and a folder. An id that is already plain only gets lower-cased.
 * Any other id has its odd characters replaced and a short hash of the original added, so `a:b` and `a-b` stay apart
 * and an id such as `../x` can not point outside the folder it is joined to.
 */
export function ticketSlug(ticketId: string): string {
  const lower = ticketId.toLowerCase();
  if (isPlain(lower)) return lower;
  const cleaned = lower.replace(/[^a-z0-9._-]+/g, '-').replace(/\.{2,}/g, '.').replace(/^[-.]+|[-.]+$/g, '').replace(/\.lock$/, '-lock');
  const hash = createHash('sha256').update(ticketId).digest('hex').slice(0, HASH_CHARS);
  return `${cleaned === '' ? 'ticket' : cleaned}-${hash}`;
}
