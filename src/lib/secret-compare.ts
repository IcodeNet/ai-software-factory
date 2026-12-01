import { createHash, timingSafeEqual } from 'node:crypto';

/** Both sides are hashed first, so the time taken does not reveal the expected secret's length. */
export function secretsMatch(presented: string, expected: string): boolean {
  const left = createHash('sha256').update(presented, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}
