/**
 * A frozen copy of how `config show` masked a value before queries and fragments were hidden (only the user parts),
 * kept so the property test can check that nothing the old masking hid is shown now. Do not change it to follow the
 * code: it is the reference, not the product.
 */
const MASK = '***';
const SCHEME_PREFIX =
  /(?:jdbc:)?(?:https?|wss?|s?ftps?|ssh|git|postgres(?:ql)?|mysql|mssql|sqlserver|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?|ldaps?|nats|kafka):[/\\]*/gi;
const SPECIAL = new Set(['http:', 'https:', 'ws:', 'wss:', 'ftp:']);

function parsed(text: string): URL | undefined {
  try {
    return new URL(text);
  } catch {
    return undefined;
  }
}

function afterSchemes(text: string): string {
  const starts = [...text.matchAll(SCHEME_PREFIX)].map((match) => match.index + match[0].length);
  const ranges: Array<[number, number]> = [];
  let next = 0;
  let open = -1;
  let lastAt = -1;
  for (let index = 0; index <= text.length; index += 1) {
    if (next < starts.length && starts[next] === index) {
      if (open !== -1 && lastAt > open) ranges.push([open, lastAt]);
      open = index;
      lastAt = -1;
      while ((starts[next] ?? Number.POSITIVE_INFINITY) <= index) next += 1;
    }
    const char = text[index];
    if (index === text.length || char === '/' || char === '\\') {
      if (open !== -1 && lastAt > open) ranges.push([open, lastAt]);
      open = -1;
      lastAt = -1;
    } else if (char === '@' && open !== -1) lastAt = index;
  }
  let out = '';
  let from = 0;
  for (const [start, end] of ranges) {
    out += `${text.slice(from, start)}${MASK}`;
    from = end;
  }
  return out + text.slice(from);
}

const leftovers = (text: string): string => afterSchemes(text.replace(/\/\/[^/]*@/g, `//${MASK}@`));

function leadingUserPart(value: string): string {
  const url = parsed(value.trim());
  if (url === undefined || (url.username === '' && url.password === '')) return value;
  const userPart = SPECIAL.has(url.protocol) ? /^([^:]*:[/\\\t\n\r]*)[^/\\?#]*@/ : /^([^:]*:[/\t\n\r]*)[^/?#]*@/;
  return value.replace(userPart, `$1${MASK}@`);
}

function oneUrl(value: string): string {
  if (!value.includes('@') || !/[:/]/.test(value)) return value;
  const written = value.trim();
  const url = parsed(written);
  if (url !== undefined && url.host !== '') {
    if (url.username === '' && url.password === '') return value;
    const bare = url.pathname === '/' && url.search === '' && url.hash === '' && !written.endsWith('/');
    url.username = MASK;
    url.password = '';
    return bare ? url.href.slice(0, -1) : url.href;
  }
  if (/^(?:[/~]|\.{1,2}[/\\]|[A-Za-z]:[/\\])/.test(written)) return value;
  const lastAt = written.lastIndexOf('@');
  return /[:/]/.test(written.slice(0, lastAt)) ? `${MASK}${written.slice(lastAt)}` : value;
}

export function mainMask(value: string): string {
  if (!value.includes('@')) return value;
  const pieces = leftovers(leadingUserPart(value))
    .split(/([\s,;]+)/)
    .map((piece, index) => (index % 2 === 1 ? piece : oneUrl(piece)))
    .join('');
  return leftovers(pieces);
}
