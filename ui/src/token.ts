const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

/** Pulls `t=<hex>` out of a location hash such as `#t=abc` or `#/setup&t=abc`; anything malformed is ignored. */
export function parseToken(hash: string): string | undefined {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  for (const part of body.split('&')) {
    if (!part.startsWith('t=')) continue;
    const candidate = part.slice(2);
    return TOKEN_PATTERN.test(candidate) ? candidate : undefined;
  }
  return undefined;
}

/** The same hash with the token removed, so it can be put back with replaceState. */
export function stripToken(hash: string): string {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const kept = body.split('&').filter((part) => part !== '' && !part.startsWith('t='));
  return kept.length === 0 ? '' : `#${kept.join('&')}`;
}

export type Route = 'setup' | 'dashboard' | 'doctor' | 'monitor' | 'pipeline' | 'docs' | 'cost';

export function parseRoute(hash: string): Route {
  const body = hash.startsWith('#') ? hash.slice(1) : hash;
  const path = body.split('&')[0] ?? '';
  if (path === '/dashboard') return 'dashboard';
  if (path === '/doctor') return 'doctor';
  if (path === '/monitor') return 'monitor';
  if (path === '/docs') return 'docs';
  if (path === '/pipeline') return 'pipeline';
  if (path === '/cost') return 'cost';
  return 'setup';
}

export const TOKEN_STORAGE_KEY = 'fx-ui-token';

/** The link's token wins; with none in the address (after a reload) the one kept for this tab is used. Anything malformed is ignored. */
export function resolveToken(hash: string, stored: string | null): string | undefined {
  const fromLink = parseToken(hash);
  if (fromLink !== undefined) return fromLink;
  return stored !== null && TOKEN_PATTERN.test(stored) ? stored : undefined;
}
