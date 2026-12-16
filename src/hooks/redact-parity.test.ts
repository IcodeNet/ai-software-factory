import { describe, expect, it } from 'vitest';
import { KEYWORD_SECRET_PATTERNS } from '../adapters/decision/keyword';
import { leaked, longestVisible, randomString, seededRandom } from '../events/__mocks__/redactionProbe.mock';
import { redactText as redactEventText } from '../events/redact';
import { redactGateText } from '../gate/redact';
import { redactDiff, redactText as redactHookText } from './redact';

/** The hook and gate redactors as they were on main before they moved to the shared rules, kept only to check the new ones never mask less. */
const OLD_HOOK_WHOLE_MATCH: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  new RegExp(KEYWORD_SECRET_PATTERNS.source, 'g'),
  /\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{20,}/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];
const OLD_HOOK_ASSIGNMENT = /\b(api[_-]?key|secret|token|password|passwd)(\s*[:=]\s*)\S+/gi;
function oldHookText(text: string): string {
  const withoutAssignments = text.replace(OLD_HOOK_ASSIGNMENT, '$1$2[redacted]');
  return OLD_HOOK_WHOLE_MATCH.reduce((current, pattern) => current.replace(pattern, '[redacted]'), withoutAssignments);
}
const OLD_GATE_EXTRA: readonly RegExp[] = [/(?<=[A-Za-z][A-Za-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/g, /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\b/g];
const oldGateText = (text: string): string => oldHookText(OLD_GATE_EXTRA.reduce((current, rule) => current.replace(rule, '[redacted]'), text));

/** A private key header, built from pieces so the secret-scan hook does not read this file as holding a key. */
const KEY_HEADER = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
const KEY_FOOTER = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
type Sample = { secret: string; text: string };
type Shape = [string, (next: () => number) => Sample];

/** Every value is invented at run time, so no source line looks like a key to the secret-scan hook. */
const pick = <T,>(next: () => number, items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
const SETTING_NAMES = ['VCS_TOKEN', 'WEBHOOK_SECRET', 'TRACKER_PAT', 'MODEL_LOW_API_KEY', 'client_secret', 'vcs-token', 'DB_PASSWORD', 'SIGNING_KEY', 'SERVICE_CREDENTIALS', 'password', 'token', 'api_key', 'access_key', 'private_key'];
const SEPARATORS = ['=', ': ', ' = ', '":"'];
const CONTEXTS: ReadonlyArray<(inner: string) => string> = [(x) => `see ${x} now`, (x) => `(${x})`, (x) => `'${x}'`, (x) => `line\n${x}\nnext`, (x) => `${x},`, (x) => x];

const SHAPES: Shape[] = [
  ['a prefixed setting name', (next) => {
    const secret = randomString(next, ALNUM, 12 + Math.floor(next() * 28));
    return { secret, text: `${pick(next, SETTING_NAMES)}${pick(next, SEPARATORS)}${secret}` };
  }],
  ['an sk-ant- key', (next) => {
    const secret = ['sk', 'ant', 'api03', randomString(next, `${LOWER}${UPPER}${next() < 0.5 ? '0123456789' : ''}`, 40)].join('-');
    return { secret, text: secret };
  }],
  ['an sk- or sk-proj- key', (next) => {
    const secret = [...(next() < 0.5 ? ['sk', 'proj'] : ['sk']), randomString(next, `${UPPER}${LOWER}`, 48)].join('-');
    return { secret, text: secret };
  }],
  ['a gh?_ token', (next) => {
    const secret = `${pick(next, ['ghp', 'gho', 'ghu', 'ghs', 'ghr'])}_${randomString(next, next() < 0.5 ? LOWER : ALNUM, 36)}`;
    return { secret, text: secret };
  }],
  ['a fine-grained code-host token', (next) => {
    const secret = ['github', 'pat', randomString(next, `${ALNUM}_`, 60)].join('_');
    return { secret, text: secret };
  }],
  ['an xox?- chat token', (next) => {
    const secret = `${pick(next, ['xoxa', 'xoxb', 'xoxp', 'xoxr', 'xoxs'])}-${randomString(next, next() < 0.5 ? LOWER : ALNUM, 30)}`;
    return { secret, text: secret };
  }],
  ['an AKIA or ASIA access key id', (next) => {
    const secret = `${pick(next, ['AKIA', 'ASIA'])}${randomString(next, next() < 0.5 ? UPPER : `${UPPER}0123456789`, 16)}`;
    return { secret, text: secret };
  }],
  ['an older 52-character tracker PAT', (next) => {
    const secret = randomString(next, `${LOWER}234567`, 52);
    return { secret, text: secret };
  }],
  ['a newer 84-character tracker PAT', (next) => {
    const secret = `${randomString(next, ALNUM, 76)}AZDO${randomString(next, ALNUM, 4)}`;
    return { secret, text: secret };
  }],
  ['a password in a web address', (next) => {
    const secret = randomString(next, ALNUM, 16);
    return { secret, text: `https://bot:${secret}@git.example.test/org/repo.git` };
  }],
  ['a secret in a web address query', (next) => {
    const secret = randomString(next, ALNUM, 24);
    return { secret, text: `https://api.example.test/v1/items?${pick(next, ['token', 'api_key', 'access_token', 'client_secret'])}=${secret}` };
  }],
  ['an email address', (next) => {
    const secret = `${randomString(next, `${LOWER}.+-`, 3 + Math.floor(next() * 80))}x@${randomString(next, LOWER, 8)}.example.test`;
    return { secret, text: secret };
  }],
  ['a bearer token', (next) => {
    const secret = randomString(next, ALNUM, 32);
    return { secret, text: `Authorization: Bearer ${secret}` };
  }],
  ['a signed web token', (next) => {
    const secret = ['eyJ' + randomString(next, ALNUM, 20), randomString(next, ALNUM, 30), randomString(next, ALNUM, 20)].join('.');
    return { secret, text: secret };
  }],
  ['a private key block', (next) => {
    const secret = randomString(next, `${ALNUM}+/`, 64);
    const end = next() < 0.5 ? `\n${KEY_FOOTER}` : '';
    return { secret, text: `${KEY_HEADER}\n${secret}${end}` };
  }],
];

const HELPERS: Array<[string, (text: string) => string, (text: string) => string]> = [
  ['src/hooks/redact.ts redactText', redactHookText, oldHookText],
  ['src/gate/redact.ts redactGateText', redactGateText, oldGateText],
];

describe.each(HELPERS)('%s on a broad set of seeded samples', (_name, redact, before) => {
  it.each(SHAPES)('should hide %s and never show more of it than before', (_shape, make) => {
    const next = seededRandom(20261216);
    for (let sample = 0; sample < 200; sample += 1) {
      const { secret, text } = make(next);
      const wrapped = pick(next, CONTEXTS)(text);
      const shown = leaked(longestVisible(secret, redact(wrapped)));
      expect(shown, `sample ${sample}: ${wrapped}`).toBe(0);
      expect(shown, `sample ${sample}: ${wrapped}`).toBeLessThanOrEqual(leaked(longestVisible(secret, before(wrapped))));
    }
  });

  it.each(['a-', 'sk-', 'sk-proj-', 'a.', 'h://', 'a@', 'x_', 'A=', 'token: ', 'eyJa.', 'Bearer ', KEY_HEADER, '-----END ', 'ghp_'])(
    'should return within a second when the input is %s repeated',
    (unit) => {
      const started = Date.now();
      redact(unit.repeat(100_000));
      expect(Date.now() - started).toBeLessThan(1000);
    },
  );
});

describe('src/hooks/redact.ts redactText', () => {
  it.each([
    ['export VCS_TOKEN=fake-value-123', 'export VCS_TOKEN=[redacted]'],
    ['TRACKER_PAT: fake-value', 'TRACKER_PAT: [redacted]'],
    ['"WEBHOOK_SECRET": "fake-value"', '"WEBHOOK_SECRET": [redacted]'],
    ['password: hunter22', 'password: [redacted]'],
  ])('should keep the setting name and mask the value when the text holds %s', (text, expected) => {
    expect(redactHookText(text)).toBe(expected);
  });

  it.each([
    'commit 8cb57cf1a2b3c4d5e6f708192a3b4c5d6e7f8091 is on main',
    'job 123e4567-e89b-12d3-a456-426614174000 queued',
    'fingerprint 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    'see https://github.com/IcodeNet/ai-software-factory/pull/25 for details',
    'the token expired, so rotate the basic auth password',
  ])('should keep stored ids and ordinary text readable when they hold no credential (%s)', (text) => {
    expect(redactHookText(text)).toBe(text);
  });

  it('should cut the input at 64 KB and mark the cut when the text is longer', () => {
    const out = redactHookText('word '.repeat(20_000));
    expect(out.endsWith('…')).toBe(true);
    expect(out.length).toBe(65_537);
  });
});

describe('src/gate/redact.ts redactGateText', () => {
  it('should cut the output at 20,000 characters when the text is longer', () => {
    expect(redactGateText('word '.repeat(20_000)).length).toBe(20_001);
  });
});

describe('src/events/redact.ts redactText rules the helpers share', () => {
  it('should mask a private key block to the end of the text when its end line is missing', () => {
    expect(redactEventText(`key ${KEY_HEADER}\n${'Abc1'.repeat(10)}`)).toBe('key [redacted]');
  });

  it('should mask the whole email address when its local part is longer than 64 characters', () => {
    expect(redactEventText(`mail ${'a'.repeat(70)}@example.test now`)).toBe('mail [redacted] now');
  });
});

describe('src/hooks/redact.ts redactDiff', () => {
  it('should mask a diff of several megabytes within a second and keep every header line', () => {
    const file = (name: string): string => `diff --git a/${name} b/${name}\n+${'a-a.a@a_'.repeat(2_000)}\n`;
    const diff = Array.from({ length: 300 }, (_, index) => file(`src/f${index}.ts`)).join('');
    expect(diff.length).toBeGreaterThan(4_000_000);
    const started = Date.now();
    const out = redactDiff(diff);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(out.match(/^diff --git /gm)).toHaveLength(300);
  });
});

describe('a setting name followed by ordinary prose', () => {
  it.each([
    ['WEBHOOK_SECRET: is required', 'WEBHOOK_SECRET: is required'],
    ['set VCS_TOKEN= your token', 'set VCS_TOKEN= your token'],
    ['VCS_TOKEN=$(vault read -field=value kv/vcs)', 'VCS_TOKEN=$(vault read -field=value kv/vcs)'],
    ['TRACKER_PAT: required.', 'TRACKER_PAT: required.'],
  ])('should leave %s readable in every redactor', (text, expected) => {
    expect(redactHookText(text)).toBe(expected);
    expect(redactGateText(text)).toBe(expected);
    expect(redactEventText(text)).toBe(expected);
  });

  it.each(['WEBHOOK_SECRET: isnotaword123', 'VCS_TOKEN=required-value-1', 'password: thesecret'])('should still mask the value when it is not a listed word (%s)', (text) => {
    expect(redactHookText(text)).toMatch(/\[redacted\]$/);
    expect(redactEventText(text)).toBe('[redacted]');
  });
});
