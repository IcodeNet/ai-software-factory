import { describe, expect, it } from 'vitest';
import { redactPayload, redactText } from './redact';

describe('redactText', () => {
  it('should mask an email address when it appears in free text', () => {
    expect(redactText('ping ada.lovelace@example.test about it')).toBe('ping [redacted] about it');
  });

  it('should mask a bearer token when it appears in free text', () => {
    expect(redactText('sent Authorization: Bearer abcdef0123456789xyz')).toBe('sent Authorization: [redacted]');
  });

  it('should mask a key=value secret when it appears in free text', () => {
    expect(redactText('retry with password=hunter2-sample')).toBe('retry with [redacted]');
  });

  it('should mask a prefixed access token when it appears in free text', () => {
    expect(redactText('token used: sample_Q2xMb3cK9pZt7Vn4Rr8s')).toBe('token used: [redacted]');
  });

  it('should mask a signed web token when it appears in free text', () => {
    expect(redactText('jwt eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl here')).toBe('jwt [redacted] here');
  });

  it('should mask credentials in a URL when a remote has user and password', () => {
    expect(redactText('cloning https://bot:s3cr3tvalue@git.example.test/repo.git')).toBe('cloning https://[redacted]git.example.test/repo.git');
  });

  it('should keep plain text when it holds no secret', () => {
    expect(redactText('verify passed on attempt 2')).toBe('verify passed on attempt 2');
  });

  it.each([
    ['VCS_TOKEN=fake-supersecretvalue1234567890', 'an upper-case name ending in TOKEN'],
    ['TICKET_TOKEN: fake-ticketvalue', 'a name ending in TOKEN with a colon'],
    ['MODEL_LOW_API_KEY=fake-modelkeyvalue', 'a name ending in API_KEY'],
    ['WEBHOOK_SECRET=fake-webhookvalue', 'a name ending in SECRET'],
    ['DB_PASSWORD=fake-dbvalue', 'a name ending in PASSWORD'],
    ['AZURE_DEVOPS_PAT=fake-patvalue', 'a name ending in PAT'],
    ['SIGNING_KEY=fake-signingvalue', 'an upper-case name ending in KEY'],
    ['SERVICE_CREDENTIALS=fake-credvalue', 'a name ending in CREDENTIALS'],
    ['client_secret=fake-clientvalue', 'a lower-case name ending in secret'],
    ['vcs-token: fake-dashvalue', 'a dashed name ending in token'],
    ['"VCS_TOKEN": "fake-jsonvalue"', 'a quoted JSON key'],
  ])('should mask %s when the setting name ends in a secret word (%s)', (secret) => {
    expect(redactText(`env ${secret} end`)).not.toContain('fake-');
  });

  it('should mask the value of a prefixed token setting when it is written as an environment line', () => {
    expect(redactText('export VCS_TOKEN=fake-supersecretvalue1234567890')).toBe('export [redacted]');
  });

  /** Built from pieces so the secret-scan hook does not read the source as a real key. All values are invented. */
  const letters = (count: number): string => 'fakeletters'.repeat(8).slice(0, count);
  const upper = (count: number): string => 'FAKEUPPER'.repeat(4).slice(0, count);
  it.each([
    [['sk', 'ant', 'api03', letters(30)].join('-'), 'an Anthropic key with letters only'],
    [['sk', 'ant', 'api03', upper(8) + letters(30)].join('-'), 'an Anthropic key with mixed-case letters only'],
    [['sk', 'proj', upper(8) + letters(30)].join('-'), 'an OpenAI project key with letters only'],
    [['sk', upper(8) + letters(30)].join('-'), 'an OpenAI key with letters only'],
    [['ghp', letters(36)].join('_'), 'a GitHub personal token with letters only'],
    [['gho', letters(36)].join('_'), 'a GitHub OAuth token with letters only'],
    [['github', 'pat', letters(40)].join('_'), 'a GitHub fine-grained token with letters only'],
    [['xoxb', letters(24)].join('-'), 'a Slack bot token with letters only'],
    [['xoxp', letters(24)].join('-'), 'a Slack user token with letters only'],
    ['AKIA' + upper(16), 'an AWS access key id'],
    ['ASIA' + upper(16), 'an AWS temporary access key id'],
    [letters(52), 'an older Azure DevOps PAT (52 lower-case characters)'],
    [upper(20) + letters(56) + 'AZDO' + 'Fake', 'a newer Azure DevOps PAT (84 characters with AZDO)'],
  ])('should mask a known token shape when it holds no digit (%#: %s)', (token) => {
    expect(redactText(`using ${token} now`)).toBe('using [redacted] now');
  });

  it.each([
    'the token expired, rotate the API key and finish the password reset flow',
    'ticket PROJ-1234 and AB#567 are linked to issue #42',
    'pushed branch fix/redactor-gaps and quarantine/PROJ-12',
    'feature/add-token-refresh merged into main',
    'commit 8cb57cf and 8cb57cf1a2b3 passed the checks',
    'see https://github.com/IcodeNet/ai-software-factory/pull/25 for details',
    'opened https://example.test/runs/42?page=2&sort=desc',
    'monkey: banana, sort_key=name, primary key: id',
    'the task-runner and sk-learn are just words',
    'tuned with sk-learn-model-selection-for-large-datasets today',
    'notes at https://docs.example.test/2026-12-15-release-notes-v2/IcodeNet/AiSoftwareFactory',
    'Asia region is ASIA and AKIA is short',
  ])('should keep ordinary text when it holds no credential (%s)', (text) => {
    expect(redactText(text)).toBe(text);
  });

  /** Invented values only, built from pieces so the secret-scan hook does not read them as keys. */
  const mixedLetters = (count: number): string => 'FAkeWEbhOOkpaRT'.repeat(10).slice(0, count);
  const base64Pieces = ['abcD3fGh', 'ijK9lmN', 'opQ7rsT', 'uvWxYz12', 'AbCd5Ef'];

  it('should mask a chat webhook secret of letters only when it sits in a web address path', () => {
    const url = ['https://hooks.slack.test/services', 'T0001FAKE', 'B0002FAKE', mixedLetters(24)].join('/');
    expect(redactText(`posted to ${url} ok`)).toBe('posted to https://hooks.slack.test/[redacted] ok');
  });

  it('should mask a long webhook token with no digit when it sits in a web address path', () => {
    const token = `${mixedLetters(30)}-${mixedLetters(20)}_${mixedLetters(16)}`;
    expect(token).toHaveLength(68);
    expect(redactText(`sent https://discord.test/api/webhooks/123456789012345678/${token} done`)).toBe('sent https://discord.test/[redacted] done');
  });

  it('should mask a signature in a query string whole when it holds a raw slash and an encoded equals sign', () => {
    const sig = ['AbC3dEf', 'GhIjK9lMn', 'OpQr+StUv7WxYz', 'AbCdEf12'].join('/');
    const out = redactText(`blob https://store.example.test/c/file.txt?sv=2021-08-06&sig=${sig}%3D end`);
    expect(out).toBe('blob https://store.example.test/c/file.txt?sv=2021-08-06&sig=[redacted]%3D end');
    expect(out).not.toContain('AbC3');
  });

  it('should mask a base64 key split by slashes when it sits in a web address path', () => {
    const out = redactText(`fetch https://files.example.test/keys/${base64Pieces.join('/')}/download now`);
    expect(out).toBe('fetch https://files.example.test/[redacted] now');
  });

  it('should mask a slashed value whole when it sits in a query string', () => {
    const value = [...base64Pieces.slice(0, 4), '345'].join('/');
    expect(redactText(`see https://app.example.test/x?value=${value} end`)).toBe('see https://app.example.test/x?value=[redacted] end');
  });

  it('should mask a lone random path part of 20 to 31 characters when it sits in a web address', () => {
    expect(redactText(`call https://x.test/${mixedLetters(24)} now`)).toBe('call https://x.test/[redacted] now');
  });

  it('should keep a pull request link readable when it holds no credential', () => {
    const link = 'https://github.com/IcodeNet/ai-software-factory/pull/25#discussion_r123';
    expect(redactText(`see ${link} please`)).toBe(`see ${link} please`);
  });

  it('should mask a long random string with slashes when it is not inside a web address', () => {
    expect(redactText(`value ${base64Pieces.join('/')} end`)).toBe('value [redacted] end');
  });

  it.each(['a-', 'sk-', 'sk-proj-', 'a.', 'h://', 'a@'])('should return quickly and cut the output when the input is %s repeated', (unit) => {
    const started = Date.now();
    const out = redactText(unit.repeat(100_000));
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out.length).toBeLessThanOrEqual(501);
  });

  it('should mask a short piece of a base64 key with the rest when it sits between two random-looking pieces', () => {
    const key = ['ypbme2uG+WOBT+WOBdJFssHr', 'r', 'DSaCKN51B4IznLf+M'].join('/');
    expect(redactText(`get https://files.example.test/keys/${key} now`)).toBe('get https://files.example.test/[redacted] now');
  });

  it('should mask the tail of a path piece when another rule would have masked only its start', () => {
    const piece = ['WOBdkEkEkE', '6iqtZV8888X7'].join('_');
    expect(redactText(`hook https://hooks.example.test/hook/${'ab'}-${piece} end`)).toBe('hook https://hooks.example.test/[redacted] end');
  });

  it('should still mask a full 40-character commit hash when it cannot be told apart from an older hex token', () => {
    expect(redactText('commit 8cb57cf1a2b3c4d5e6f708192a3b4c5d6e7f8091 ok')).toBe('commit [redacted] ok');
  });

  it('should cut a long string when it exceeds the per-string limit', () => {
    expect(redactText('a'.repeat(600))).toBe(`${'a'.repeat(500)}…`);
  });
});

describe('redactPayload', () => {
  it('should drop the whole value when the key names a secret', () => {
    expect(redactPayload({ apiKey: 'plain', nested: { client_secret: 'x', Authorization: 'y', userEmail: 'z' } })).toEqual({
      apiKey: '[redacted]',
      nested: { client_secret: '[redacted]', Authorization: '[redacted]', userEmail: '[redacted]' },
    });
  });

  it('should drop the whole value when the key names a personal access token', () => {
    expect(redactPayload({ AZURE_DEVOPS_PAT: 'plain', adoPat: 'plain', 'vcs-pat': 'plain', path: 'src/a.ts', patch: 'diff', compat: 'yes' })).toEqual({
      AZURE_DEVOPS_PAT: '[redacted]',
      adoPat: '[redacted]',
      'vcs-pat': '[redacted]',
      path: 'src/a.ts',
      patch: 'diff',
      compat: 'yes',
    });
  });

  it('should redact strings inside arrays when the payload holds a list', () => {
    expect(redactPayload({ notes: ['ok', 'mail bob@example.test'] })).toEqual({ notes: ['ok', 'mail [redacted]'] });
  });

  it('should keep numbers and booleans when they are not secrets', () => {
    expect(redactPayload({ attempt: 2, passed: true, reason: null })).toEqual({ attempt: 2, passed: true, reason: null });
  });

  it('should return an empty object when no payload is given', () => {
    expect(redactPayload(undefined)).toEqual({});
  });

  it('should replace the payload with a size marker when it is too large to store', () => {
    expect(redactPayload({ a: 'x'.repeat(400), b: 'x'.repeat(400), c: 'x'.repeat(400), d: 'x'.repeat(400), e: 'x'.repeat(400), f: 'x'.repeat(400) })).toEqual({
      truncated: true,
      originalBytes: 2443,
    });
  });

  it('should cut nesting when the payload is deeper than the limit', () => {
    expect(redactPayload({ a: { b: { c: { d: { e: { f: { g: 1 } } } } } } })).toEqual({ a: { b: { c: { d: { e: { f: '[redacted]' } } } } } });
  });
});

/** The redactor as it was on main before this change, kept only to check that the new rules are never worse. */
const MAIN_RULES: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /(?<=[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/g,
  /\b(?:bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g,
  /\b[A-Za-z][A-Za-z0-9_-]{1,10}_[A-Za-z0-9]{16,}\b/g,
  /\b(?:secret|token|password|passwd|api[_-]?key|access[_-]?key)\s*[:=]\s*\S+/gi,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{32,}={0,2}/g,
];
const mainRedactText = (text: string): string => MAIN_RULES.reduce((current, rule) => current.replace(rule, '[redacted]'), text);

/** A small seeded random generator (mulberry32), so the probe is the same on every run. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomString(next: () => number, alphabet: string, length: number): string {
  return Array.from({ length }, () => alphabet[Math.floor(next() * alphabet.length)]).join('');
}

/** Length of the longest run of the secret's characters that is still visible in the output. */
function longestVisible(secret: string, output: string): number {
  let best = 0;
  for (let start = 0; start < secret.length; start += 1) {
    for (let end = start + best + 1; end <= secret.length && output.includes(secret.slice(start, end)); end += 1) best = end - start;
  }
  return best;
}

/** Up to 3 characters can match the words around the key by chance (`now`, `ow`), so only 4 or more count as shown. */
const leaked = (shown: number): number => (shown >= 4 ? shown : 0);

describe('redactText probe on random keys in web address paths', () => {
  const upperLower = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const shapes: Array<[string, (next: () => number) => { secret: string; text: string }]> = [
    ['a 44-character base64 key holding a slash', (next) => {
      const body = randomString(next, `${upperLower}+/`, 43);
      const secret = `${body}=`;
      return { secret, text: `get https://files.example.test/keys/${secret}/download now` };
    }],
    ['a 44-character base64 key at the end of the path', (next) => {
      const secret = randomString(next, `${upperLower}+/`, 44);
      return { secret, text: `get https://files.example.test/keys/${secret} now` };
    }],
    ['a 24-letter chat webhook secret with no digit', (next) => {
      const secret = randomString(next, upperLower.slice(0, 52), 24);
      return { secret, text: `posted https://hooks.example.test/services/T0AB12CD/B0EF34GH/${secret} ok` };
    }],
    ['a 68-character base64url webhook token', (next) => {
      const secret = randomString(next, `${upperLower}-_`, 68);
      return { secret, text: `sent https://hooks.example.test/api/webhooks/123456789012345678/${secret} done` };
    }],
  ];

  it.each(shapes)('should show no 8 characters in a row of %s, and never more than main did', (_name, make) => {
    const next = seededRandom(20261216);
    for (let sample = 0; sample < 300; sample += 1) {
      const { secret, text } = make(next);
      const shown = longestVisible(secret, redactText(text));
      expect(shown, `sample ${sample}: ${secret}`).toBeLessThan(8);
      expect(leaked(shown), `sample ${sample}: ${secret}`).toBeLessThanOrEqual(leaked(longestVisible(secret, mainRedactText(text))));
    }
  });
});
