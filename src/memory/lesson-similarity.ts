/** Words too common to tell two lessons apart. */
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'before', 'after', 'when', 'was', 'were', 'are', 'its', 'not', 'never', 'always', 'then', 'than', 'only']);

/** Lower-case word set with punctuation, numbers and stop words removed, so wording noise does not block a match. */
export function lessonTerms(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/[^\p{L}\s]/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 2 && !STOP_WORDS.has(word));
  return new Set(words);
}

/** Jaccard similarity of the two term sets: shared terms over all terms, 0 to 1. Two empty texts score 0. */
export function lessonSimilarity(a: string, b: string): number {
  const left = lessonTerms(a);
  const right = lessonTerms(b);
  const shared = [...left].filter((term) => right.has(term)).length;
  const total = new Set([...left, ...right]).size;
  return total === 0 ? 0 : shared / total;
}

/** High enough that two lessons must say the same thing in nearly the same words; no model call is made. */
export const NEAR_DUPLICATE_THRESHOLD = 0.8;

export function isNearDuplicate(a: string, b: string, threshold = NEAR_DUPLICATE_THRESHOLD): boolean {
  return lessonSimilarity(a, b) >= threshold;
}
