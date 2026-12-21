import { seededRandom } from '../../events/__mocks__/redactionProbe.mock';

/**
 * A generator and its oracles for the seeded property test of the value masking: thousands of values built from a
 * fixed starting number (the seed), so every run builds the same values and a failure can be repeated. Each secret is
 * an invented marker (`SECRET12X`). Property-test generators and oracles under `__mocks__` are an accepted exception
 * to "no logic in tests": the test itself only compares their output with literals.
 */
export interface AddressProbe {
  value: string;
  /**
   * Markers that a reader of one address at a time puts in a user part, query or fragment, and that `new URL()` puts
   * there when it reads from the start of an address to the end of the value, so an address written after a query is
   * part of that query.
   */
  hidden: string[];
  /** Markers that `new URL()`, reading the whole value as one address as `fetch` does, puts in a user part, query or fragment. */
  hiddenWhole: string[];
}

const SCHEMES = ['http://', 'https://', 'HTTPS://', 'http:', 'https:/', 'ws://', 'ftp://', 'redis://', 'postgres://', 'jdbc:mysql://', 'git+ssh://', 'x:', 'http\n://', '//', '/\\', '\\/', '\\\\', '/\\/', '//\\'];
const HOSTS = ['h.example', 'a-b.example', '127.0.0.1', '[::1]', 'H.EXAMPLE'];
const PORTS = ['', '', ':8080', ':6379'];
const PATHS = ['', '/', '/a', '/a;b', '/a,b', '/a b', '/a\tb', '/a@b', '/v1;', '/db', '/x/y z', '/p;x=1,y'];
const HOSTLESS = ['localhost:3000/', 'jdbc:mysql://', 'mailto:a@b.example', 'x:y', 'localhost:3000/a@b'];
const SEPARATORS = [', ', ',', ';', ' ', '\t', '\n', ' ; ', ',\n'];
const BEFORE = ['', '', 'curl -sf ', 'foo ', 'x, ', 'see: ', '\u0001'];
const AFTER = ['', '', ' done', ';', ' ', ',', ' why?'];
/** The text around an address in a command or a document: quotes, a flag, a key, brackets and JSON. */
const WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ['', ''],
  ['', ''],
  ['', ''],
  ['"', '"'],
  ["'", "'"],
  ['--url=', ''],
  ['url=', ''],
  ['(', ')'],
  ['<', '>'],
  ['[', ']'],
  ['{"url":"', '"}'],
];

type Next = () => number;
const pick = <T>(next: Next, items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
/** A secret in a user part, query or fragment (`SECRET12X`), or a token in a path (`TOKEN12X`). */
const MARKER = /(?:SECRET|TOKEN)\d+X/g;
const USER_OR_QUERY_MARKER = /SECRET\d+X/g;

/** Builds `count` values from a fixed seed, so a failing case is the same on every run. */
export function makeAddressProbes(seed: number, count: number): AddressProbe[] {
  const next = seededRandom(seed);
  let markers = 0;
  const marker = (): string => `SECRET${(markers += 1)}X`;
  const userinfo = (): string =>
    pick(next, ['', '', `u:${marker()}@`, `:${marker()}@`, `${marker()}@`, `u@x:a b,${marker()}@`, `u:p;${marker()}@`, `u:${marker()}#w@`, `u:${marker()}?w@`, `${marker()}#x@`, `u:${marker()}#a?b@`]);
  const query = (): string =>
    pick(next, ['', '', '?', `?t=${marker()}`, `?a=1;b=${marker()}`, `?;${marker()}`, `? ${marker()}`, `?u=a@b&p=${marker()}`, `?a=1,b ${marker()}`, `?\t${marker()}`, `?#${marker()}`]);
  const fragment = (): string => pick(next, ['', '', '#', `#${marker()}`, `#a?${marker()}`, `#;${marker()}`, `# ${marker()}`]);
  // A path can hold a token too (`/hooks/TOKEN12X/send`): shown in an address alone, hidden when it falls inside the query of an address before it.
  const token = (): string => `TOKEN${(markers += 1)}X`;
  const path = (): string => (next() < 0.15 ? pick(next, [`/cb;sig=${token()}`, `/hooks/${token()}/send`, `/a,${token()}`]) : pick(next, PATHS));
  const address = (): string => {
    if (next() < 0.25) return `${pick(next, HOSTLESS)}${pick(next, ['', '/db'])}${query()}${fragment()}`;
    return `${pick(next, SCHEMES)}${userinfo()}${pick(next, HOSTS)}${pick(next, PORTS)}${path()}${query()}${fragment()}`;
  };
  return Array.from({ length: count }, () => {
    const addresses = Array.from({ length: 1 + Math.floor(next() * 3) }, address);
    let value = pick(next, BEFORE);
    const starts: number[] = [];
    addresses.forEach((one, index) => {
      const [open, close] = pick(next, WRAPPERS);
      value += `${index === 0 ? '' : pick(next, SEPARATORS)}${open}`;
      starts.push(value.length);
      value += `${one}${close}`;
    });
    value += pick(next, AFTER);
    const toEnd = starts.flatMap((start) => urlMarkers(value.slice(start)));
    return { value, hidden: [...new Set([...addresses.flatMap(hiddenMarkers), ...toEnd])], hiddenWhole: urlMarkers(value.trim()) };
  });
}

const DRIVES = ['C:', 'c:', 'D:', 'x:'];
const DRIVE_SLASHES = ['\\\\', '\\', '/', '//', '\\/', '/\\', '////'];
const DRIVE_PREFIXES = ['--dir=', '-d=', 'dir=', 'path=', '"', "'", '--out="'];

/**
 * Builds `count` Windows paths with a drive letter behind a flag, a key or a quote (`--dir=C:\\work\\a?b`). No
 * browser or `curl` sends a drive path anywhere, so each value must be shown as written, its `?` and `#` included.
 */
export function makeDrivePathProbes(seed: number, count: number): string[] {
  const next = seededRandom(seed);
  return Array.from({ length: count }, () => {
    const slashes = pick(next, DRIVE_SLASHES);
    return `${pick(next, DRIVE_PREFIXES)}${pick(next, DRIVES)}${slashes}work${slashes}a?b${pick(next, ['', '#c', '&d=1'])}`;
  });
}

/** The markers in `text` that `new URL()` reads in a user part, query or fragment; none when it cannot read it. */
function urlMarkers(text: string): string[] {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return [];
  }
  const secret = [url.username, url.password, url.search, url.hash].join(' ');
  return [...text.matchAll(MARKER)].map((match) => match[0]).filter((one) => secret.includes(one));
}

/**
 * The markers that some reader of the address alone puts in a user part, query or fragment: `new URL()`; git and
 * database clients, which end the user part at the last `@` before the first `/` after `://` (or after a leading
 * `//`), so a `#` or `?` in a password does not end it; a browser, which reads a leading `/\`, `\/` or `\\` as `//`
 * and ends the user part at either kind of slash; and, for an address `new URL()` cannot read, everything after
 * its first `?` or `#`, since its parts cannot be told apart.
 */
function hiddenMarkers(address: string): string[] {
  const found = urlMarkers(address);
  const schemeSlashes = address.indexOf('://');
  const mixedStart = /^[/\\]{2}/.test(address) && !address.startsWith('//');
  const authorityAt = /^[/\\]{2}/.test(address) ? 2 : schemeSlashes === -1 ? -1 : schemeSlashes + 3;
  if (authorityAt !== -1) {
    const authority = address.slice(authorityAt).split(mixedStart ? /[/\\]/ : '/', 1)[0] ?? '';
    const userPart = authority.slice(0, Math.max(0, authority.lastIndexOf('@')));
    found.push(...[...userPart.matchAll(MARKER)].map((match) => match[0]));
  }
  const markAt = address.search(/[?#]/);
  if (markAt !== -1 && !canRead(address)) found.push(...[...address.slice(markAt + 1).matchAll(MARKER)].map((match) => match[0]));
  return found;
}

function canRead(address: string): boolean {
  try {
    new URL(address);
    return true;
  } catch {
    return false;
  }
}

/** The markers that `shown` still holds although a reader puts them in a hidden part: `hidden`, plus `hiddenWhole` when the value is read as one address. */
export function shownMarkers(probe: AddressProbe, shown: string, readWhole: boolean): string[] {
  return [...probe.hidden, ...(readWhole ? probe.hiddenWhole : [])].filter((marker) => shown.includes(marker));
}

/**
 * The markers that `before` (the older masking) hid and `shown` shows. Path tokens are left out: the older masking hid
 * a path only by chance, when it hid up to an `@` in the query, which no reader takes as the end of a user part.
 */
export function markersShownAgain(probe: AddressProbe, before: string, shown: string): string[] {
  return [...probe.value.matchAll(USER_OR_QUERY_MARKER)].map((match) => match[0]).filter((marker) => !before.includes(marker) && shown.includes(marker));
}
