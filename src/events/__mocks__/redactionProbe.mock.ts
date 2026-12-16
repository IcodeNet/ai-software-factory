/** Helpers for the redaction probes: a seeded random generator and a measure of how much of a secret is still visible. */

/** A small seeded random generator (mulberry32), so the probe is the same on every run. */
export function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function randomString(next: () => number, alphabet: string, length: number): string {
  return Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
}

/** Length of the longest run of the secret's characters that is still visible in the output. */
export function longestVisible(secret: string, output: string): number {
  let best = 0;
  for (let start = 0; start < secret.length; start += 1) {
    for (let end = start + best + 1; end <= secret.length && output.includes(secret.slice(start, end)); end += 1) best = end - start;
  }
  return best;
}

/** Up to 3 characters can match the words around the key by chance (`now`, `ow`), so only 4 or more count as shown. */
export const leaked = (shown: number): number => (shown >= 4 ? shown : 0);
