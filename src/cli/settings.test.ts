import { describe, expect, it } from 'vitest';
import { findSetting, listSettings, looksSecretByName, maskUrlCredentials, schemaKeys, suggestNames, validateValue } from './settings';
import { SETTING_META } from './settings-meta';
import { makeAddressProbes, makeDrivePathProbes, markersShownAgain, shownMarkers } from './__mocks__/addressProbe.mock';
import { mainMask } from './__mocks__/mainMask.mock';

describe('listSettings', () => {
  it('should describe every key loadConfig reads when the metadata table is complete', () => {
    expect(Object.keys(SETTING_META).sort()).toEqual([...schemaKeys()].sort());
  });

  it('should report every setting when read from the current schema', () => {
    expect(listSettings()).toHaveLength(146);
  });

  it('should mark WEBHOOK_SECRET required and secret when the schema has no default for it', () => {
    expect(findSetting('WEBHOOK_SECRET')).toMatchObject({ required: true, secret: true, group: 'webhook' });
  });

  it('should read the default from the schema when a setting has one', () => {
    expect(findSetting('PORT')).toMatchObject({ default: '3000', type: 'integer', required: false });
  });

  it('should list the allowed values when the setting is an enum', () => {
    expect(findSetting('VCS_PROVIDER')?.allowed).toEqual(['none', 'github', 'azure_devops']);
  });

  it('should leave the default out when the setting is a secret', () => {
    expect(findSetting('SOURCE_SECRETS')?.default).toBeUndefined();
  });

  it('should note the condition when a setting is required only with another one', () => {
    expect(findSetting('AGENT_RUNNER_SCRIPT_DIR')?.requiredWhen).toBe('AGENT_RUNNER=scripted');
  });
});

describe('looksSecretByName', () => {
  it('should flag a name when it ends in _TOKEN', () => {
    expect(looksSecretByName('SOMETHING_TOKEN')).toBe(true);
  });

  it('should not flag a name when it only mentions a token in the middle', () => {
    expect(looksSecretByName('TOKEN_LIMIT')).toBe(false);
  });
});

describe('validateValue', () => {
  it('should return the schema message when the value is the wrong type', () => {
    expect(validateValue('PORT', 'abc')).toBe('Invalid input: expected number, received NaN');
  });

  it('should return undefined when the value is accepted', () => {
    expect(validateValue('PORT', '4000')).toBeUndefined();
  });
});

describe('maskUrlCredentials', () => {
  it('should hide the user part of every address when a value holds more than one', () => {
    const cases: Array<[string, string]> = [
      ['https://u:SECRET@a.acme-widgets.example/v1,https://u2:SECRET2@b.acme-widgets.example', 'https://***@a.acme-widgets.example/v1,https://***@b.acme-widgets.example'],
      ['https://ok.acme-widgets.example/v1 https://u2:SECRET2@b.acme-widgets.example', 'https://ok.acme-widgets.example/v1 https://***@b.acme-widgets.example'],
      ['http://a@b.example/ http://u:SECRET@c.example', 'http://***@b.example/ http://***@c.example'],
      ['http://a@b.example\nhttp://u:SECRET@c.example', 'http://***@b.example\nhttp://***@c.example'],
      ['http://u:SECRET@a.example,http://u2:SECRET2@b.example', 'http://***@a.example,http://***@b.example'],
    ];
    for (const [value, shown] of cases) {
      expect(maskUrlCredentials(value)).toBe(shown);
      expect(maskUrlCredentials(value)).not.toMatch(/SECRET/);
    }
  });

  it('should hide a password that holds a space, tab or line break', () => {
    for (const value of ['http://u:SE CRET@host.example', 'http://u:SE\tCRET@host.example', 'http://u:SE\nCRET@host.example', 'http://u:SE\r\nCRET@host.example']) {
      expect(maskUrlCredentials(value)).toBe('http://***@host.example');
    }
  });

  it('should hide a password with blank space in an address written with fewer than two slashes', () => {
    for (const value of ['http:u:SE CRET@host.example', 'http:/u:SE CRET@host.example', 'http:\\\\u:SE CRET@host.example', 'http:u:SE\tCRET@host.example', 'http:u:SE\nCRET@host.example']) {
      const shown = maskUrlCredentials(value);
      expect(shown).not.toMatch(/SE|CRET/);
      expect(shown).toContain('***@host.example');
    }
  });

  it('should hide a slash-less address that follows another in a list', () => {
    const shown = maskUrlCredentials('http://ok.example/x http:u:SE CRET@c.example');
    expect(shown).not.toMatch(/SE|CRET/);
  });

  it('should leave an email, a git address and plain text with a colon as written', () => {
    for (const value of ['bot@acme-widgets.example', 'git@github.com:acme/repo.git', 'note: ask bot@acme-widgets.example']) {
      expect(maskUrlCredentials(value)).toBe(value);
    }
  });

  it('should hide a password with blank space after three or more mixed slashes or backslashes', () => {
    for (const value of ['http:\\\\\\u:SE CRET@host.example', 'https:\\\\\\u:SE CRET@host.example', 'http:\\/\\u:SE CRET@host.example', 'http:/\\/u:SE CRET@host.example', 'smtp:u:SE CRET@host.example', 'jdbc:mysql:u:SE CRET@host.example']) {
      const shown = maskUrlCredentials(value);
      expect(shown).not.toMatch(/SE|CRET/);
      expect(shown).toContain('***@host.example');
    }
  });

  it('should hide a user part of any length after any number of slashes or backslashes', () => {
    for (const value of [`http:u:${'x'.repeat(2100)} y@host.example`, `http:${'\\\\'.repeat(9)}u:SE CRET@host.example`, 'http:u:p@ss@host.example/x']) {
      const shown = maskUrlCredentials(value);
      expect(shown).not.toMatch(/xxxx|SE|CRET|p@ss/);
      expect(shown).toContain('***@host.example');
    }
  });

  it('should leave file paths that hold an @ as written', () => {
    for (const value of ['/work/@acme/widget', './vendor/@acme/widget', '~/src/@acme/widget', 'C:\\work\\@acme\\widget', 'D:/work/@acme']) {
      expect(maskUrlCredentials(value)).toBe(value);
    }
  });

  it('should hide the user part of a whole value that new URL() reads as one address', () => {
    const cases = [
      'https://u:SE@,CRET@host.example',
      'http:a@b:SE CRET@host.example',
      'http:/\t/u:SECRET@host.example',
      'ht\ttp:u:SE CRET@host.example',
      'http://a@ok.example/x/foo://u:SE\\CR,ET@h.example',
    ];
    for (const value of cases) expect(maskUrlCredentials(value)).not.toMatch(/SE|CRET/);
  });

  it('should never show the user name or password that new URL() reads in a value', () => {
    const values = [
      'https://u:SE@,CRET@host.example', 'http:a@b:SE CRET@host.example', 'http:/\t/u:SECRET@host.example', 'ht\ttp:u:SE CRET@host.example',
      'http:\\\\\\u:SE CRET@host.example', 'http://u:SE CRET@host.example', 'https://user:p@ss@factory.example', 'http:u:p@host.example',
      'HTTPS:U:SECRET@HOST.EXAMPLE', 'ws://u:SECRET@h.example/x', 'ftp:\\\\u:SECRET@h.example', 'ssh://git:SECRET@h.example',
    ];
    for (const value of values) {
      const url = new URL(value.trim());
      const shown = maskUrlCredentials(value);
      for (const part of [url.username, url.password].map((text) => decodeURIComponent(text)).filter((text) => text.length > 1 && text !== 'git')) {
        expect(shown).not.toContain(part);
      }
    }
  });

  /** Each value is about 1 MB and is timed on its own, so a value that takes time growing with the square of its length fails loudly. */
  it.each([
    ['many schemes', `${'http:'.repeat(200_000)} http://h.example/@`],
    ['many schemes with a user', `${'http:u'.repeat(166_667)}@`],
    ['commas and @', ',@'.repeat(500_000)],
    ['spaces and @', ' @'.repeat(500_000)],
    ['a run of letters before a ?', `${'x'.repeat(1_000_000)}?`],
    ['a run of letters before an @', `${'x'.repeat(1_000_000)}@`],
    ['a run of letters before a #', `${'x'.repeat(1_000_000)}#`],
    ['a base64 header before an address', `curl -H X ${'aB3+'.repeat(250_000)} https://h/?t=1`],
    ['a list full of queries', 'http://h.example/?,'.repeat(52_632)],
    ['a query and many words with a colon', `http://h.example/? ${'a:b '.repeat(250_000)}`],
    ['many schemes before ?#', `${'http:'.repeat(200_000)}?#`],
    ['marks only', '?#'.repeat(500_000)],
    ['marks before text', `${'?#'.repeat(500_000)}x`],
    ['a list of queries split by ;', 'http://h.example/?;'.repeat(52_632)],
    ['a long run of ?', `https://u:p@h.example${'?'.repeat(1_000_000)}`],
    ['words with a colon and a ?', 'a:b?, '.repeat(166_667)],
    ['marks and ;', '?;'.repeat(500_000)],
    ['marks and ,', '#,'.repeat(500_000)],
    ['text, marks and ;', 'x?;'.repeat(333_334)],
    ['both marks and ;', '?#;'.repeat(333_334)],
    ['schemes, marks and ;', 'http:?;'.repeat(142_858)],
    ['many addresses with // and a query', '//h.example/?t=1 '.repeat(58_824)],
    ['a query then many addresses', `https://h.example/?t=1 ${'https://y.example/p '.repeat(50_000)}`],
    ['a query then many addresses with // and no space', `https://h.example/?t=1,${'//y.example/p,'.repeat(66_667)}`],
    ['a long run of slashes before a ?', `${'/'.repeat(1_000_000)}?x`],
    ['a long run of slashes after a letter', `a${'/'.repeat(1_000_000)}?x`],
    ['many addresses with /\\ and no space', '/\\a'.repeat(333_334)],
    ['many server paths with a ?', '\\\\a\\b?'.repeat(166_667)],
    ['a long run of mixed slashes and backslashes before a ?', `${'/\\'.repeat(500_000)}?x`],
    ['backslash pairs with an @', '\\\\a@'.repeat(250_000)],
    ['a long run of slashes with no backslash before a letter', `${'/'.repeat(1_000_000)}x`],
    ['a long run of slashes with no backslash before an @', `${'/'.repeat(1_000_000)}u:p@h`],
    ['a long run of mixed slashes and backslashes before an @', `${'/\\'.repeat(500_000)}u:p@h`],
    ['many slash runs with a backslash and an @', '/\\/u:p@h '.repeat(100_000)],
    ['many drive paths with doubled backslashes behind a flag', '--d=C:\\\\a?b '.repeat(100_000)],
    ['many drive paths with an @ behind a flag', '--d=C:/a@b '.repeat(100_000)],
    ['a long key before a drive path with an @', `${'k'.repeat(1_000_000)}=C:/a@b`],
    ['a drive letter before a long run of slashes and backslashes', `--d=C:${'\\/'.repeat(500_000)}h/?t=1`],
  ])('should mask a long value quickly when it is %s', (_shape, value) => {
    const started = Date.now();
    maskUrlCredentials(value);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('should hide the user part of an address packed into the path of another', () => {
    const shown = maskUrlCredentials('http://ok.example/x/http://u:SECRET@c.example');
    expect(shown).not.toMatch(/SECRET/);
    expect(shown).toContain('//***@c.example');
  });

  it('should hide user and password when a URL carries them', () => {
    expect(maskUrlCredentials('https://user:pw@host.example/v1')).toBe('https://***@host.example/v1');
  });

  it('should hide the whole password when it holds more than one @', () => {
    expect([maskUrlCredentials('https://acme-user:p@ss@factory.acme-widgets.example'), maskUrlCredentials('http://a@b@c@factory.acme-widgets.example/v1')]).toEqual(['https://***@factory.acme-widgets.example', 'http://***@factory.acme-widgets.example/v1']);
  });

  it('should hide the user and password and keep the slashes as written when the address has no // or a single /', () => {
    expect([maskUrlCredentials('http:acme-user:planted-marker@factory.acme-widgets.example'), maskUrlCredentials('http:/acme-user:planted-marker@factory.acme-widgets.example')]).toEqual(['http:***@factory.acme-widgets.example', 'http:/***@factory.acme-widgets.example']);
  });

  it('should hide the user name when only a user name or only a password is written', () => {
    expect([maskUrlCredentials('http://acme-user@127.0.0.1:3000'), maskUrlCredentials('http://:planted-marker@127.0.0.1:3000')]).toEqual(['http://***@127.0.0.1:3000', 'http://***@127.0.0.1:3000']);
  });

  it('should hide a percent-encoded user and password when they hold escaped characters', () => {
    expect(maskUrlCredentials('http://acme%40user:planted%3Amarker@127.0.0.1:3000/')).toBe('http://***@127.0.0.1:3000/');
  });

  it('should hide the user and password when the host is an IPv6 address', () => {
    expect(maskUrlCredentials('https://acme-user:planted-marker@[::1]:3000')).toBe('https://***@[::1]:3000');
  });

  it('should keep only what follows the last @, and a scheme up to its //, when the value does not parse as a URL', () => {
    expect([maskUrlCredentials('acme-user:planted-marker@127.0.0.1:3000'), maskUrlCredentials('http://acme-user:planted-marker@'), maskUrlCredentials('acme:acme-user:planted-marker@127.0.0.1')]).toEqual(['***@127.0.0.1:3000', 'http://***@', '***@127.0.0.1']);
  });

  it('should show a non-empty query and fragment as ?*** and #*** and keep the path when an address has them', () => {
    const cases: Array<[string, string]> = [
      ['http://host.example/?t=SECRET@x', 'http://host.example/?***'],
      ['http://host.example/v1/jobs?token=SECRET#SECRET2', 'http://host.example/v1/jobs?***#***'],
      ['http://127.0.0.1:3000#SECRET', 'http://127.0.0.1:3000#***'],
      ['http://host.example/#a?SECRET', 'http://host.example/#***'],
      ['https://acme-user:SECRET@host.example/v1?k=SECRET2', 'https://***@host.example/v1?***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should leave an empty query or fragment as written', () => {
    expect([maskUrlCredentials('http://host.example/?'), maskUrlCredentials('http://host.example/?#'), maskUrlCredentials('http://host.example/?#SECRET')]).toEqual(['http://host.example/?', 'http://host.example/?#', 'http://host.example/?#***']);
  });

  it('should hide the query of every address when a value holds more than one', () => {
    expect(maskUrlCredentials('http://a.example/?t=SECRET,http://b.example/x?t=SECRET2 http://c.example/')).toBe('http://a.example/?***,http://b.example/***?*** http://c.example/');
  });

  it('should hide the rest of a query that holds a comma, semicolon or blank space up to the next address', () => {
    expect([maskUrlCredentials('http://a.example/?t=SE CRET'), maskUrlCredentials('http://a.example/?a=1,b=SECRET;c=SECRET2 http://b.example/')]).toEqual(['http://a.example/?*** ***', 'http://a.example/?***,***;*** http://b.example/']);
  });

  it('should hide a query or fragment whose first character is a list separator, with the rest of it', () => {
    const cases: Array<[string, string]> = [
      ['https://h.example/?;token=SECRET', 'https://h.example/?;***'],
      ['https://h.example/? token=SECRET', 'https://h.example/? ***'],
      ['https://h.example/#,x=SECRET', 'https://h.example/#,***'],
      ['https://h.example/?#,x=SECRET', 'https://h.example/?#,***'],
      ['https://u:SECRET@h.example/?\ttoken=SECRET2', 'https://***@h.example/?\t***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should keep a bare ? or # as written when nothing follows the mark but a separator at the end', () => {
    expect([maskUrlCredentials('https://h.example/?'), maskUrlCredentials('https://h.example/#'), maskUrlCredentials('https://u:SECRET@h.example?'), maskUrlCredentials('https://h.example/? '), maskUrlCredentials('https://h.example/?;'), maskUrlCredentials('https://h.example/#;')]).toEqual([
      'https://h.example/?',
      'https://h.example/#',
      'https://***@h.example?',
      'https://h.example/? ',
      'https://h.example/?;',
      'https://h.example/#;',
    ]);
  });

  it('should hide a query or fragment when a separator or blank space stands in the address before the ? or #', () => {
    const cases: Array<[string, string]> = [
      ['https://d.example/api;jsessionid=abc?token=SECRET', 'https://d.example/api;jsessionid=abc?***'],
      ['https://h.example/a,b?token=SECRET', 'https://h.example/a,b?***'],
      ['https://h.example/v1;?token=SECRET', 'https://h.example/v1;?***'],
      ['https://h.example/;#x=SECRET', 'https://h.example/;#***'],
      ['https://h.example/ ?token=SECRET', 'https://h.example/ ?***'],
      ['https://h.example;?token=SECRET', 'https://h.example;?***'],
      ['https://h.example/\t?token=SECRET', 'https://h.example/\t?***'],
      ['https://h.ex\tample/?token=SECRET', 'https://h.ex\tample/?***'],
      ['https://h.example/pa\nth?;SECRET', 'https://h.example/pa\nth?;***'],
      ['https://h.example/?\t#x=SECRET', 'https://h.example/?\t#***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should hide the user part and the query when a separator stands in the address before the ?', () => {
    const cases: Array<[string, string]> = [
      ['https://u:SECRET@h.example/;?t=SECRET2', 'https://***@h.example/;?***'],
      ['https://u:SECRET@h.example/a;b?t=SECRET2', 'https://***@h.example/a;b?***'],
      ['http://x.example/ https://u:SECRET@h.example/a;b?t=SECRET2', 'http://x.example/ https://***@h.example/a;b?***'],
      ['https://u:SECRET@h.example/a b?t=SECRET2,https://b.example/', 'https://***@h.example/a b?***,https://b.example/'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should read an address after a bare ? or # as part of the query when only a tab or line break stands between them, since new URL() drops those', () => {
    const cases: Array<[string, string]> = [
      ['https://h.example/?\thttps://b.example/x?t=SECRET', 'https://h.example/?\t***'],
      ['https://h.example/#\nhttps://b.example/x#SECRET', 'https://h.example/#\n***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should show the host of an address after a bare ? or # and a list separator, and hide its path, as after a query with text in it', () => {
    const cases: Array<[string, string]> = [
      ['https://h.example/?; https://y.example/?t=SECRET', 'https://h.example/?; https://y.example/?***'],
      ['https://h.example/?;http:b.example/SECRET', 'https://h.example/?;http:b.example/***'],
      ['https://h.example/?;http://b.example/SECRET', 'https://h.example/?;http://b.example/***'],
      ['https://h.example/?;https://b.example/x;SECRET', 'https://h.example/?;https://b.example/***;***'],
      ['https://h.example/?,https://b.example/x?t=SECRET', 'https://h.example/?,https://b.example/***?***'],
      ['https://h.example/? https://u:SECRET@b.example/x#SECRET2', 'https://h.example/? https://***@b.example/***#***'],
      ['https://h.example/#, https://b.example/hooks/SECRET/send', 'https://h.example/#, https://b.example/***'],
      ['https://h.example/?#; --url=https://b.example/x?t=SECRET', 'https://h.example/?#; --url=https://b.example/***?***'],
    ];
    for (const [value, shown] of cases) expect([maskUrlCredentials(value), maskUrlCredentials(value, 'VERIFY_COMMANDS')]).toEqual([shown, shown]);
  });

  it('should read the shown form the same when it is masked again after a bare ? and a list separator', () => {
    expect(maskUrlCredentials('https://h.example/?, https://***@b.example/***?***')).toBe('https://h.example/?, https://***@b.example/***?***');
  });

  it('should hide everything after a bare ? and a list separator in a setting of type url, since it is read whole as one address', () => {
    expect(maskUrlCredentials('https://h.example/?; https://b.example/x?t=SECRET', 'DECISION_URL')).toBe('https://h.example/?***');
  });

  it('should hide the query of an address with no host when it follows text that is not an address', () => {
    expect(maskUrlCredentials('foo jdbc:mysql://h.example/db?password=SECRET')).toBe('foo jdbc:mysql://h.example/db?***');
  });

  it('should hide the rest of a list that follows text ending in ? when the text sits inside an address', () => {
    expect([maskUrlCredentials('https://a.example/x, why?'), maskUrlCredentials('https://a.example/x, why? really')]).toEqual(['https://a.example/x, why?', 'https://a.example/x, why? ***']);
  });

  it('should hide the query of an address with a scheme but no host when it has one', () => {
    expect([maskUrlCredentials('jdbc:mysql://h.example/db?password=SECRET'), maskUrlCredentials('localhost:3000/?token=SECRET'), maskUrlCredentials('a:b?c')]).toEqual(['jdbc:mysql://h.example/db?***', 'localhost:3000/?***', 'a:b?***']);
  });

  it('should hide from the first ? or # with text after it when new URL() cannot read the joined address', () => {
    const cases: Array<[string, string]> = [
      ['curl -sf http://127.0.0.1:8080 localhost:3000/?token=SECRET', 'curl -sf http://127.0.0.1:8080 localhost:3000/?***'],
      ['https://a.example localhost:3000/?t=SECRET', 'https://a.example localhost:3000/?***'],
      ['redis://:SECRET@h:6379, localhost:3000/?t=SECRET2', 'redis://***@h:6379, localhost:3000/?***'],
      ['https://a.example:443,jdbc:mysql://h/db?password=SECRET', 'https://a.example:443,jdbc:mysql://h/db?***'],
      ['https://a.example:80, x:y?SECRET', 'https://a.example:80, x:y?***'],
      ['http://[::1] localhost:3000/?t=SECRET', 'http://[::1] localhost:3000/?***'],
      ['https://a.example:8080 ;?t=SECRET', 'https://a.example:8080 ;?***'],
      ['http://[::1]:8080;?t=SECRET', 'http://[::1]:8080;?***'],
      ['http://[fe80::1%25eth0]/?t=SECRET', 'http://[fe80::1%25eth0]/?***'],
      ['https://a.example:8080 #;SECRET', 'https://a.example:8080 #;***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should keep a bare ? or # as written when new URL() cannot read the address and no text follows the mark', () => {
    expect([maskUrlCredentials('https://a.example:8080 ;?'), maskUrlCredentials('https://a.example:8080 ?#;')]).toEqual(['https://a.example:8080 ;?', 'https://a.example:8080 ?#;']);
  });

  it('should hide the query, and the text before the last @, when an address with no host has an @ before or inside its query', () => {
    const cases: Array<[string, string]> = [
      ['jdbc:mysql://h.example/db?user=u@x&password=SECRET', 'jdbc:mysql://***'],
      ['jdbc:mysql://u:SECRET@h.example/db?password=SECRET2', 'jdbc:mysql://***@h.example/db?***'],
      ['mailto:a@b.example?subject=SECRET', '***@b.example?***'],
      ['localhost:3000/a@b?t=SECRET', '***@b?***'],
      ['u:p@localhost:3000/?t=SECRET', '***@localhost:3000/?***'],
      ['x:y@h?t=SECRET', '***@h?***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should hide the host with the query when an @ in the query follows a bare host, since git reads the user part up to that @', () => {
    expect([maskUrlCredentials('http://h.example?u=a@b&p=SECRET'), maskUrlCredentials('https://h.example/x?u=a@b.example#SECRET2')]).toEqual(['http://***', 'https://h.example/x?***#***']);
  });

  /**
   * A seeded property test: values built from a fixed starting number, so every run builds the same values. Each seed
   * builds addresses alone, behind quotes, flags, keys, brackets and JSON, with `#` and `?` in passwords.
   */
  it.each([20261221, 1, 42, 99999999])('should hide every marker a reader puts in a hidden part, and all the old masking hid, when values are built from seed %i', (seed) => {
    const probes = makeAddressProbes(seed, 2500);
    const shown = probes.map((probe) => maskUrlCredentials(probe.value));
    const shownAsUrl = probes.map((probe) => maskUrlCredentials(probe.value, 'DECISION_URL'));
    const before = probes.map((probe) => mainMask(probe.value));
    expect(probes.flatMap((probe, index) => shownMarkers(probe, shown[index] ?? '', false))).toEqual([]);
    expect(probes.flatMap((probe, index) => shownMarkers(probe, shownAsUrl[index] ?? '', true))).toEqual([]);
    expect(probes.flatMap((probe, index) => markersShownAgain(probe, before[index] ?? '', shown[index] ?? ''))).toEqual([]);
    expect(probes.flatMap((probe, index) => markersShownAgain(probe, before[index] ?? '', shownAsUrl[index] ?? ''))).toEqual([]);
    expect(shown.filter((value) => maskUrlCredentials(value) !== value)).toEqual([]);
    expect(shownAsUrl.filter((value) => maskUrlCredentials(value, 'DECISION_URL') !== value)).toEqual([]);
    expect(probes.reduce((total, probe) => total + probe.hidden.length, 0)).toBeGreaterThan(8_000);
  });

  it('should mask thousands of built values quickly', () => {
    const probes = makeAddressProbes(20261221, 6000);
    const started = Date.now();
    for (const probe of probes) maskUrlCredentials(probe.value);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('should hide the whole user part when a password holds # or ?, as git and database clients read it', () => {
    const cases: Array<[string, string]> = [
      ['https://admin:SECRET#word@h.example/v1', 'https://***'],
      ['https://admin:SECRET?word@h.example/v1', 'https://***'],
      ['postgres://user:SECRET#ss@h.example/db', 'postgres://***'],
      ['redis://:SECRET#x@h.example:6379', 'redis://***'],
      ['https://SECRETTOKEN#x@h.example/', 'https://***'],
      ['curl -sf https://admin:SECRET#word@h.example/ok', 'curl -sf https://***'],
      ['x:u:SECRET#w@h.example/a', '***'],
    ];
    for (const [value, shown] of cases) expect([maskUrlCredentials(value), maskUrlCredentials(value, 'DECISION_URL')]).toEqual([shown, shown]);
  });

  it('should hide the query of an address that stands behind a flag, a key, quotes or brackets', () => {
    const cases: Array<[string, string]> = [
      ['curl --url=https://u:SECRET@h.example/x?token=SECRET2', 'curl --url=https://***@h.example/x?***'],
      ['npm test;smoke --url=https://h.example/health?token=SECRET', 'npm test;smoke --url=https://h.example/health?***'],
      ['scanner --api "https://h.example/v1?key=SECRET"', 'scanner --api "https://h.example/v1?***'],
      ["scanner --api 'https://h.example/v1?key=SECRET'", "scanner --api 'https://h.example/v1?***"],
      ['url=https://h.example/?t=SECRET', 'url=https://h.example/?***'],
      ['(https://h.example/?t=SECRET)', '(https://h.example/?***'],
      ['<https://h.example/?t=SECRET>', '<https://h.example/?***'],
      ['{"url":"https://h.example/?t=SECRET"}', '{"url":"https://h.example/?***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should hide the query when a control character or a line break stands before or inside the scheme', () => {
    expect([maskUrlCredentials('\u0001https://h.example/?t=SECRET'), maskUrlCredentials('http\n://h.example/?t=SECRET')]).toEqual(['\u0001https://h.example/?***', 'http\n://h.example/?***']);
  });

  it('should hide everything after the first ? or # when a setting of type url holds addresses in its query', () => {
    const cases: Array<[string, string]> = [
      ['https://d.example/v1?cb=https://a.example/x,https://b.example/y&token=SECRET', 'https://d.example/v1?***'],
      ['https://d.example/v1?scope=a https://b.example/&token=SECRET', 'https://d.example/v1?***'],
      ['https://u:SECRET@h.example/v1?k=SECRET2#part', 'https://***@h.example/v1?***#***'],
      ['https://h.example/?', 'https://h.example/?'],
      ['https://h.example/?#SECRET', 'https://h.example/?#***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value, 'DECISION_URL')).toBe(shown);
  });

  it('should hide everything after the first ; of a SQL Server address', () => {
    expect([maskUrlCredentials('jdbc:sqlserver://h.example;databaseName=db;user=sa;password=SECRET'), maskUrlCredentials('mssql://h.example;password=SECRET'), maskUrlCredentials('jdbc:jtds:sqlserver://h.example;password=SECRET')]).toEqual(['jdbc:sqlserver://h.example;***;***;***', 'mssql://h.example;***', 'jdbc:jtds:sqlserver://h.example;***']);
  });

  it('should hide the query up to the next address when text of the query stands before it in the same piece', () => {
    const cases: Array<[string, string]> = [
      ['scanner --api "https://h.example/x?ids=1,2&token=SECRET&next=https://z.example/"', 'scanner --api "https://h.example/x?***,***'],
      ['scanner --api https://h.example/x?ids=1,2&token=SECRET&next=https://z.example/', 'scanner --api https://h.example/x?***,***'],
      ['curl -sf https://h.example/a?scope=a,b&state=SECRET&redirect_uri=https://app.example/cb', 'curl -sf https://h.example/a?***,***'],
      ['curl -sf "https://h.example/a?scope=a,b&state=SECRET&redirect_uri=https://app.example/cb"', 'curl -sf "https://h.example/a?***,***'],
      ['https://h.example/x?ids=1,2&token=SECRET&next=https://z.example/', 'https://h.example/x?***,***'],
      ['curl -sf "https://h.example/a;v=1?token=SECRET&cb=https://z.example/"', 'curl -sf "https://h.example/a;v=1?***'],
      ['curl -sf https://h.example/a;v=1?token=SECRET&cb=https://z.example/', 'curl -sf https://h.example/a;v=1?***'],
      ['curl -sf "https://h.example/a;b?token=SECRET&cb=https://z.example/"', 'curl -sf "https://h.example/a;b?***'],
      ['curl -sf https://h.example/a;b?token=SECRET&cb=https://z.example/', 'curl -sf https://h.example/a;b?***'],
    ];
    for (const [value, shown] of cases) expect([maskUrlCredentials(value), maskUrlCredentials(value, 'SCAN_COMMAND'), maskUrlCredentials(value, 'VERIFY_COMMANDS')]).toEqual([shown, shown, shown]);
  });

  it('should hide a secret after an address inside a query when a ; , or space in the path stands before the ?', () => {
    const cases: Array<[string, string]> = [
      ['curl -sf "https://h.example/a;jsessionid=1?redirect_uri=https://app.example/cb&client_secret=SECRET"', 'curl -sf "https://h.example/a;jsessionid=1?***'],
      ['https://h.example/a;b?redirect_uri=https://app.example/cb&client_secret=SECRET', 'https://h.example/a;b?***'],
      ['https://h.example/a,b?redirect_uri=https://app.example/cb&client_secret=SECRET', 'https://h.example/a,b?***'],
      ['https://h.example/a b?redirect_uri=https://app.example/cb&client_secret=SECRET', 'https://h.example/a b?***'],
      ['https://h.example/a;b?x=https://app.example/cb&client_secret=SECRET', 'https://h.example/a;b?***'],
      ['curl https://h.example/a;b?token=ONE&cb=https://z.example/SECRET', 'curl https://h.example/a;b?***'],
      ['https://u,:p?w@h.example/auth?redirect_uri=https://app.example/cb&client_secret=SECRET', 'https://***'],
    ];
    for (const [value, shown] of cases) expect([maskUrlCredentials(value), maskUrlCredentials(value, 'SCAN_COMMAND'), maskUrlCredentials(value, 'VERIFY_COMMANDS')]).toEqual([shown, shown, shown]);
  });

  it('should still hide each address of a list when the first one has a ; in its path before its ?', () => {
    expect(maskUrlCredentials('https://h.example/a;b?x=1 https://b.example/?t=SECRET2')).toBe('https://h.example/a;b?*** https://b.example/?***');
  });

  it('should hide a query or fragment that holds only ? or # marks', () => {
    expect([maskUrlCredentials('curl https://h.example/??', 'SCAN_COMMAND'), maskUrlCredentials('https://h.example/#?'), maskUrlCredentials('https://h.example/?#'), maskUrlCredentials('https://h.example/?')]).toEqual(['curl https://h.example/?***', 'https://h.example/#***', 'https://h.example/?#', 'https://h.example/?']);
  });

  it('should hide a secret after an address inside a query when that address follows a key', () => {
    expect(maskUrlCredentials('curl https://h.example/x?a=1,redirect_uri=https://app.example/cb&client_secret=SECRET', 'VERIFY_COMMANDS')).toBe('curl https://h.example/x?***,***');
  });

  it('should still hide each address of a list when the next one starts an item or stands behind a flag or a quote', () => {
    const cases: Array<[string, string]> = [
      ['https://a.example/?x=SECRET,https://b.example/?t=SECRET2', 'https://a.example/?***,https://b.example/?***'],
      ['https://a.example/?x=SECRET https://u:SECRET3@b.example/?t=SECRET2', 'https://a.example/?*** https://***@b.example/?***'],
      ['curl "https://a.example/?x=SECRET" "https://b.example/?t=SECRET2"', 'curl "https://a.example/?*** "https://b.example/?***'],
      ['curl --url=https://a.example/?x=SECRET --url=https://b.example/?t=SECRET2', 'curl --url=https://a.example/?*** --url=https://b.example/?***'],
      ['https://a.example/?x=SECRET url=https://b.example/?t=SECRET2', 'https://a.example/?*** ***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should hide the path of an address that follows a query or fragment with text in it, since a reader of the whole value reads it as part of that query', () => {
    const cases: Array<[string, string]> = [
      ['https://h.example/?a=1, https://y.example/cb;sig=SECRET', 'https://h.example/?***, https://y.example/***;***'],
      ['https://h.example/?a=1 https://y.example/hooks/SECRET/send?q=SECRET2', 'https://h.example/?*** https://y.example/***?***'],
      ['curl "https://h.example/#a" "https://y.example/hooks/SECRET/send"', 'curl "https://h.example/#*** "https://y.example/***'],
      ['https://a.example/?x=1, https://b.example/p, https://c.example/q;sig=SECRET', 'https://a.example/?***, https://b.example/***, https://c.example/***;***'],
      ['https://a.example/?x=1, https://b.example/p, sig=SECRET', 'https://a.example/?***, https://b.example/***, ***'],
      ['https://a.example/?, https://b.example/cb;sig=SECRET', 'https://a.example/?, https://b.example/***;***'],
      ['https://a.example/?x=1 https://u:SECRET@b.example:8080/p', 'https://a.example/?*** https://***@b.example:8080/***'],
    ];
    for (const [value, shown] of cases) expect([maskUrlCredentials(value), maskUrlCredentials(value, 'VERIFY_COMMANDS')]).toEqual([shown, shown]);
  });

  it('should show the path of an address in a list when the address before it has no query or fragment', () => {
    expect([maskUrlCredentials('https://a.example/x, https://b.example/cb;v=1'), maskUrlCredentials('https://a.example/?x=1, https://b.example')]).toEqual(['https://a.example/x, https://b.example/cb;v=1', 'https://a.example/?***, https://b.example']);
  });

  it('should hide the query and fragment of an address written with // and no scheme', () => {
    const cases: Array<[string, string]> = [
      ['//h.example/?token=SECRET', '//h.example/?***'],
      ['//h.example/x#SECRET', '//h.example/x#***'],
      ['curl -sf //h.example/?token=SECRET', 'curl -sf //h.example/?***'],
      ['npm test;smoke //h.example/health?token=SECRET', 'npm test;smoke //h.example/health?***'],
      ['//u:SECRET@h.example/?t=SECRET2', '//***@h.example/?***'],
      ['https://a.example/?x=1, //h.example/cb;sig=SECRET', 'https://a.example/?***, ***;***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should hide the query, fragment and user part of an address that starts with a mix of two slashes and backslashes', () => {
    const cases: Array<[string, string]> = [
      ['/\\h.example/?t=SECRET', '/\\h.example/?***'],
      ['\\/h.example/x#SECRET', '\\/h.example/x#***'],
      ['\\\\server\\share?x=SECRET', '\\\\server\\share?***'],
      ['curl -sf /\\h.example/?token=SECRET', 'curl -sf /\\h.example/?***'],
      ['--url=\\\\h.example/?token=SECRET', '--url=\\\\h.example/?***'],
      ['a, /\\h.example/?t=SECRET', 'a, /\\h.example/?***'],
      ['/\\u:SECRET@h.example/', '/\\***@h.example/'],
      ['\\/u:SECRET@h.example/?t=SECRET2', '\\/***@h.example/?***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should hide the query and password of an address that starts with a run of three or more slashes that holds a backslash', () => {
    const cases: Array<[string, string]> = [
      ['/\\\\h.example/?t=SECRET', '/\\\\h.example/?***'],
      ['/\\/h.example/?t=SECRET', '/\\/h.example/?***'],
      ['//\\h.example/?t=SECRET', '//\\h.example/?***'],
      ['/\\/\\h/?t=SECRET', '/\\/\\h/?***'],
      ['///\\h/?t=SECRET', '///\\h/?***'],
      ['/\\/u:SECRET@h/?t=SECRET2', '/\\/***@h/?***'],
      ['/\\\\u:SECRET@h/', '/\\\\***@h/'],
      ['/\\/\\u:SECRET@h/', '/\\/\\***@h/'],
      ['curl -sf ///\\h/?t=SECRET', 'curl -sf ///\\h/?***'],
    ];
    for (const [value, shown] of cases) expect(maskUrlCredentials(value)).toBe(shown);
  });

  it('should leave a path that starts with three or more forward slashes as written', () => {
    for (const value of ['///work/a?b', '////work/a?b#c', '///work/@acme/widget']) expect(maskUrlCredentials(value)).toBe(value);
  });

  it('should hide the query of an address inside the query or fragment of a drive path behind a flag or key', () => {
    expect(maskUrlCredentials('--dir=C:/a?next=//h/?t=SECRET', 'VERIFY_COMMANDS')).toBe('--dir=C:/a?next=//h/?***');
    expect(maskUrlCredentials('--dir=C:\\a?next=\\\\h\\x?t=SECRET', 'VERIFY_COMMANDS')).not.toContain('SECRET');
    expect(maskUrlCredentials('dir=C:/a#x=//h/?t=SECRET', 'VERIFY_COMMANDS')).not.toContain('SECRET');
  });

  it('should hide the query and fragment of a drive letter followed by // and a name behind a flag, a key or a quote', () => {
    expect(maskUrlCredentials('--dir=C://h.example/?t=SECRET', 'VERIFY_COMMANDS')).toBe('--dir=C://h.example/?***');
    expect(maskUrlCredentials('dir=C://h.example/#SECRET', 'VERIFY_COMMANDS')).toBe('dir=C://h.example/#***');
    expect(maskUrlCredentials('"C://h.example/?t=SECRET"', 'VERIFY_COMMANDS')).not.toContain('SECRET');
    expect(maskUrlCredentials('--dir=C://u@h.example/?t=SECRET', 'VERIFY_COMMANDS')).not.toContain('SECRET');
    expect(maskUrlCredentials('--dir=C:/a/c://h.example/?t=SECRET', 'VERIFY_COMMANDS')).not.toContain('SECRET');
    expect(maskUrlCredentials('--d=C:/a --e=C://h.example/?t=SECRET', 'VERIFY_COMMANDS')).not.toContain('SECRET');
  });

  it('should leave a Windows path with a drive letter as written when a flag, a key or a quote stands before it', () => {
    const values = ['--dir=C:\\\\work\\\\a?b', 'dir=C:\\\\work\\\\a?b', '"C:\\\\work\\\\a?b#c"', '--dir=C:\\work\\a?b', '--dir=C:////work/a?b', '--url=x:\\\\h/?t=1'];
    expect(values.map((value) => maskUrlCredentials(value))).toEqual(values);
  });

  it('should leave built Windows paths with a drive letter behind a flag, a key or a quote as written, their ? included', () => {
    const values = makeDrivePathProbes(20261221, 500);
    expect(values.filter((value) => maskUrlCredentials(value) !== value)).toEqual([]);
  });

  it('should read the user part of a drive path behind a flag or a key like one with nothing in front', () => {
    expect(['--dir=C:\\\\work\\\\a@b', 'C:\\\\work\\\\a@b', '--dir=C:/work/@acme/widget', 'dir=C:\\work\\@acme'].map((value) => maskUrlCredentials(value))).toEqual(['--dir=C:\\\\work\\\\***@b', 'C:\\\\work\\\\***@b', '--dir=C:/work/@acme/widget', 'dir=C:\\work\\@acme']);
  });

  it('should hide the query of an address that follows a drive path behind a flag', () => {
    expect(maskUrlCredentials('--dir=C:\\\\work --url=\\\\h.example/?t=SECRET')).toBe('--dir=C:\\\\work --url=\\\\h.example/?***');
  });

  it('should leave a lone backslash, a pair of backslashes and a Windows or relative path as written', () => {
    for (const value of ['\\', '\\\\', 'C:\\work\\a', 'C:\\work\\a?b', '\\\\server\\share', '.\\a?b', '\\\\ why?', 'a\\b']) expect(maskUrlCredentials(value)).toBe(value);
  });

  it('should give the same text when a shown value is masked again', () => {
    const shapes = [
      'https://acme-user:SECRET@h.example/v1?token=SECRET2#part',
      'https://h.example/?;token=SECRET',
      'https://u:SECRET@h.example/?\ttoken=SECRET2',
      'http://a.example/?a=1,b=SECRET;c=SECRET2 http://b.example/',
      'jdbc:mysql://h.example/db?a=1,b=SECRET',
      'localhost:3000/?token=SECRET',
      'https://u:SECRET@h.example?#',
      'http:acme-user:SE CRET@h.example',
      'https://h.example/#a?SECRET',
      'https://u:SECRET@h.example?;token=SECRET2',
      'https://u:SECRET@h.example#;token=SECRET2',
      'https://d.example/api;jsessionid=abc?token=SECRET',
      'https://u:SECRET@h.example/;?t=SECRET2',
      'https://h.example/?;https://b.example/x;SECRET',
      'https://h.example/?\t#x=SECRET',
    ];
    const shown = shapes.map((value) => maskUrlCredentials(value));
    expect(shown.map((value) => maskUrlCredentials(value))).toEqual(shown);
  });

  it('should leave a path or text with ? or # that is not an address as written', () => {
    for (const value of ['/work/acme?draft', 'issue #42', 'why?', 'abc#1', './a?b', 'C:\\work\\a?b', 'C:/work/a?b#c', '#ff0000', 'en-GB,fr#x', '0 0 12 ? * MON', 'bot@acme.example', 'http://h.example/path/@me', 'git@h.example:org/repo.git', 'a%3Fb%23c', 'a\uff1fb\uff20c', 'note: ask bot@acme.example', '// why?', '///work/a?b']) expect(maskUrlCredentials(value)).toBe(value);
  });

  it('should show the value as written when it has no user part', () => {
    expect([maskUrlCredentials('http://127.0.0.1:3000/people/@acme'), maskUrlCredentials('bot@acme-widgets.example'), maskUrlCredentials('4000'), maskUrlCredentials('')]).toEqual(['http://127.0.0.1:3000/people/@acme', 'bot@acme-widgets.example', '4000', '']);
  });
});

describe('suggestNames', () => {
  it('should offer names with the same first word when the name is unknown', () => {
    expect(suggestNames('VCS_TOKENN')).toEqual(['VCS_PROVIDER', 'VCS_TOKEN', 'VCS_ORG_URL']);
  });
});

describe('findSetting for the per-step runner settings', () => {
  it.each(['AGENT_RUNNER_IMPLEMENT', 'AGENT_RUNNER_REPAIR', 'AGENT_RUNNER_REVIEW'])('should list the five runners as the allowed values for %s', (name) => {
    expect(findSetting(name)?.allowed).toEqual(['codex', 'claude-code', 'scion', 'hermes', 'scripted']);
  });
});

describe('findSetting range', () => {
  it.each([
    ['PORT', '1 to 65535'],
    ['MAX_ATTEMPTS', '1 to 3'],
    ['REVIEW_MAX_REASKS', '0 to 2'],
    ['DECISION_REVIEW_THRESHOLD', '0 to 1'],
    ['AGENT_TIMEOUT_MS', '1 or more'],
    ['WEBHOOK_RATE_LIMIT_PER_MINUTE', '0 or more'],
  ])('should say the limits of %s as %s', (name, expected) => {
    expect(findSetting(name)?.range).toBe(expected);
  });

  it('should give no range to a setting that is not a number', () => {
    expect(findSetting('LOG_LEVEL')?.range).toBeUndefined();
  });
});
