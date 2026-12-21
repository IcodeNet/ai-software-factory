import { seededRandom } from '../../events/__mocks__/redactionProbe.mock';

/** A value made of addresses and text, with the markers that `new URL()`, reading each address alone, puts in a user part, query or fragment. */
export interface AddressProbe {
  value: string;
  hidden: string[];
}

const SCHEMES = ['http://', 'https://', 'HTTPS://', 'http:', 'https:/', 'ws://', 'ftp://', 'redis://', 'postgres://', 'jdbc:mysql://', 'git+ssh://', 'x:'];
const HOSTS = ['h.example', 'a-b.example', '127.0.0.1', '[::1]', 'H.EXAMPLE'];
const PORTS = ['', '', ':8080', ':6379'];
const PATHS = ['', '/', '/a', '/a;b', '/a,b', '/a b', '/a\tb', '/a@b', '/v1;', '/db', '/x/y z', '/p;x=1,y'];
const HOSTLESS = ['localhost:3000/', 'jdbc:mysql://', 'mailto:a@b.example', 'x:y', 'localhost:3000/a@b'];
const SEPARATORS = [', ', ',', ';', ' ', '\t', '\n', ' ; ', ',\n'];
const BEFORE = ['', '', 'curl -sf ', 'foo ', 'x, ', 'see: '];
const AFTER = ['', '', ' done', ';', ' ', ',', ' why?'];

type Next = () => number;
const pick = <T>(next: Next, items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;

/** Builds `count` values from a fixed seed, so a failing case is the same on every run. */
export function makeAddressProbes(seed: number, count: number): AddressProbe[] {
  const next = seededRandom(seed);
  let markers = 0;
  const marker = (): string => `SECRET${(markers += 1)}X`;
  const userinfo = (): string => pick(next, ['', '', `u:${marker()}@`, `:${marker()}@`, `${marker()}@`, `u@x:a b,${marker()}@`, `u:p;${marker()}@`]);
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
      value += `${index === 0 ? '' : pick(next, SEPARATORS)}${one}`;
    });
    value += pick(next, AFTER);
    return { value, hidden: addresses.flatMap(hiddenMarkers) };
  });
}

/** The markers that `new URL()` reads in the address's user part, query or fragment; the oracle is the URL reader, not the masking code. */
function hiddenMarkers(address: string): string[] {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return [];
  }
  const secret = [url.username, url.password, url.search, url.hash].join(' ');
  return [...address.matchAll(/SECRET\d+X/g)].map((match) => match[0]).filter((one) => secret.includes(one));
}
