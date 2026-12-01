import { describe, expect, it } from 'vitest';
import { ownersFor, parseCodeowners, patternToRegex } from './codeowners';

const FILE = ['# owners', '*       @example-org/everyone', '*.js    @js-owner', '/build/logs/ @build-team', 'docs/*  docs@example.test', 'apps/   @apps-team', '/apps/legacy', '**/logs @log-team', '!secret @nobody'].join('\n');

const parsed = parseCodeowners(FILE);

describe('patternToRegex', () => {
  it('should match at any depth when the pattern has no slash', () => {
    expect(patternToRegex('*.js').test('src/deep/app.js')).toBe(true);
  });

  it('should match only at the root when the pattern starts with a slash', () => {
    expect(patternToRegex('/build/logs/').test('nested/build/logs/a.log')).toBe(false);
  });

  it('should not match subfolders when the last segment is a wildcard', () => {
    expect(patternToRegex('docs/*').test('docs/guides/intro.md')).toBe(false);
  });

  it('should match a directory anywhere when the pattern starts with a double star', () => {
    expect(patternToRegex('**/logs').test('a/b/logs/out.txt')).toBe(true);
  });
});

describe('ownersFor', () => {
  it('should pick the last matching line when several lines match', () => {
    expect(ownersFor(parsed, 'src/app.js')).toMatchObject({ line: 3, owners: ['@js-owner'] });
  });

  it('should return a rule with no owners when the last match clears ownership', () => {
    expect(ownersFor(parsed, 'apps/legacy/readme.md')).toMatchObject({ line: 7, owners: [] });
  });

  it('should match a rooted folder pattern when the file sits below it', () => {
    expect(ownersFor(parsed, 'build/logs/today.log')).toMatchObject({ line: 8, owners: ['@log-team'] });
  });

  it('should match an email owner when the pattern is a single folder level', () => {
    expect(ownersFor(parsed, 'docs/intro.md')).toMatchObject({ line: 5, owners: ['docs@example.test'] });
  });
});

describe('parseCodeowners', () => {
  it('should list a negation line as invalid when the file uses one', () => {
    expect(parsed.invalid).toEqual([{ line: 9, reason: 'negation (!) is not supported' }]);
  });

  it('should drop a trailing comment when a line has one', () => {
    expect(parseCodeowners('*.md @docs # docs team').rules[0]?.owners).toEqual(['@docs']);
  });
});
