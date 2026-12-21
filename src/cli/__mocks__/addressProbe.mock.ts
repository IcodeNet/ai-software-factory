import { seededRandom } from '../../events/__mocks__/redactionProbe.mock';

/**
 * A generator and its oracles for the seeded property test of the value masking: thousands of values built from a
 * fixed starting number (the seed), so every run builds the same values and a failure can be repeated. Each secret is
 * an invented marker (`SECRET12X`). Property-test generators and oracles under `__mocks__` are an accepted exception
 * to "no logic in tests": the test itself only compares their output with literals.
 */
export interface AddressProbe {
  value: string;
  /** Markers that a reader of one address at a time puts in a user part, query or fragment. */
  hidden: string[];
  /** Markers that `new URL()`, reading the whole value as one address as `fetch` does, puts in a user part, query or fragment. */
  hiddenWhole: string[];
}

const SCHEMES = ['http://', 'https://', 'HTTPS://', 'http:', 'https:/', 'ws://', 'ftp://', 'redis://', 'postgres://', 'jdbc:mysql://', 'git+ssh://', 'x:', 'http\n://'];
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
const MARKER = /SECRET\d+X/g;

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
  const address = (): string => {
    if (next() < 0.25) return `${pick(next, HOSTLESS)}${pick(next, ['', '/db'])}${query()}${fragment()}`;
    return `${pick(next, SCHEMES)}${userinfo()}${pick(next, HOSTS)}${pick(next, PORTS)}${pick(next, PATHS)}${query()}${fragment()}`;
  };
  return Array.from({ length: count }, () => {
    const addresses = Array.from({ length: 1 + Math.floor(next() * 3) }, address);
    let value = pick(next, BEFORE);
    addresses.forEach((one, index) => {
      const [open, close] = pick(next, WRAPPERS);
      value += `${index === 0 ? '' : pick(next, SEPARATORS)}${open}${one}${close}`;
    });
    value += pick(next, AFTER);
    return { value, hidden: [...new Set(addresses.flatMap(hiddenMarkers))], hiddenWhole: urlMarkers(value.trim()) };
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
 * database clients, which end the user part at the last `@` before the first `/` after `://`, so a `#` or `?` in a
 * password does not end it; and, for an address `new URL()` cannot read, everything after its first `?` or `#`, since
 * its parts cannot be told apart.
 */
function hiddenMarkers(address: string): string[] {
  const found = urlMarkers(address);
  const slashes = address.indexOf('://');
  if (slashes !== -1) {
    const authority = address.slice(slashes + 3).split('/', 1)[0] ?? '';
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

/** The markers that `before` (the older masking) hid and `shown` shows. */
export function markersShownAgain(probe: AddressProbe, before: string, shown: string): string[] {
  return [...probe.value.matchAll(MARKER)].map((match) => match[0]).filter((marker) => !before.includes(marker) && shown.includes(marker));
}
