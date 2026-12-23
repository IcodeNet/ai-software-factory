import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeMockCliContext } from './__mocks__/makeMockCliContext.mock';
import { createRequire } from 'node:module';
import { dotenvMatchesOracle, makeDotenvTexts, summariseMatches } from './__mocks__/dotenvLineProbe.mock';
import { makeMockOddFolder } from './__mocks__/makeMockOddFolder.mock';
import { DOTENV_LINE, dotenvAssignments, effectiveEnv, formatValue, readableByOthers, readEnvFile, retiredEnvFile, removeLine, resolveEnvFilePath, upsertLine, writeFileAtomic } from './env-file';

describe('resolveEnvFilePath', () => {
  it('should use ./.env against cwd when no flag or variable is given', () => {
    expect(resolveEnvFilePath(undefined, {}, '/work')).toBe('/work/.env');
  });

  it('should prefer the flag when both the flag and FACTORY_ENV_FILE are given', () => {
    expect(resolveEnvFilePath('a.env', { FACTORY_ENV_FILE: 'b.env' }, '/work')).toBe('/work/a.env');
  });

  it('should use FACTORY_ENV_FILE when no flag is given', () => {
    expect(resolveEnvFilePath(undefined, { FACTORY_ENV_FILE: '/abs/b.env' }, '/work')).toBe('/abs/b.env');
  });
});

describe('readEnvFile', () => {
  it('should report exists false and no values when the file is missing', () => {
    expect(readEnvFile('/no/such/.env')).toEqual({ path: '/no/such/.env', exists: false, values: {} });
  });

  it('should record the error instead of throwing when the path is a folder', () => {
    const context = makeMockCliContext();

    expect(readEnvFile(context.cwd)).toEqual({ path: context.cwd, exists: true, values: {}, error: 'EISDIR' });
  });
});

describe('effectiveEnv', () => {
  it('should let the shell win when both define a key', () => {
    expect(effectiveEnv({ path: 'f', exists: true, values: { PORT: '1', LOG_LEVEL: 'warn' } }, { PORT: '2' })).toEqual({ PORT: '2', LOG_LEVEL: 'warn' });
  });
});

describe('retiredEnvFile', () => {
  it('should name a factory.env that sits beside the settings file', () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-'));
    fs.writeFileSync(path.join(dir, 'factory.env'), 'PORT=1\n');

    expect(retiredEnvFile(path.join(dir, '.env'), dir)?.path).toBe(path.join(dir, 'factory.env'));
  });

  it('should not flag factory.env when the person chose that file as the settings file', () => {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-'));
    fs.writeFileSync(path.join(dir, 'factory.env'), 'PORT=1\n');

    expect(retiredEnvFile(path.join(dir, 'factory.env'), dir)).toBeUndefined();
  });

  it('should quote each path in the move Fix when the folder name holds a space, a quote and $', () => {
    const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-'));
    const dir = makeMockOddFolder(base);
    fs.writeFileSync(path.join(dir, 'factory.env'), 'PORT=1\n');

    expect(retiredEnvFile(path.join(dir, '.env'), dir)?.fix).toBe(`{ echo; cat '${base}/acme widgets o'\\''brien $HOME/factory.env'; } >> '${base}/acme widgets o'\\''brien $HOME/.env' && chmod 600 '${base}/acme widgets o'\\''brien $HOME/.env' && rm '${base}/acme widgets o'\\''brien $HOME/factory.env'   # moves its settings into the one settings file`);
  });
});

describe('readableByOthers', () => {
  it('should be true when group or others may read the file', () => {
    const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-')), '.env');
    fs.writeFileSync(file, 'PORT=1\n');
    fs.chmodSync(file, 0o640);

    expect(readableByOthers(file)).toBe(true);
  });

  it('should be false when only the owner may read the file', () => {
    const file = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'factory-envfile-')), '.env');
    fs.writeFileSync(file, 'PORT=1\n', { mode: 0o600 });

    expect(readableByOthers(file)).toBe(false);
  });
});

describe('formatValue', () => {
  it('should single-quote a value when it holds a space or #', () => {
    expect(formatValue('npm test;npm run build')).toBe("'npm test;npm run build'");
  });

  it('should leave a plain value bare when it needs no quoting', () => {
    expect(formatValue('./data/repo')).toBe('./data/repo');
  });
});

describe('readEnvFile', () => {
  it('should give the new values when the file changes to text of the same length after a read', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=1\n');
    readEnvFile(context.envFile);
    fs.writeFileSync(context.envFile, 'PORT=2\n');

    expect(readEnvFile(context.envFile).values).toEqual({ PORT: '2' });
  });

  it('should give each caller its own values when one caller changes what it was given', () => {
    const context = makeMockCliContext();
    fs.writeFileSync(context.envFile, 'PORT=1\n');
    readEnvFile(context.envFile).values.PORT = '9';

    expect(readEnvFile(context.envFile).values).toEqual({ PORT: '1' });
  });
});

describe('upsertLine', () => {
  it('should append the key when the text does not have it', () => {
    expect(upsertLine('A=1\n', 'B', '2')).toBe('A=1\nB=2\n');
  });

  it('should replace an export-prefixed line when the key matches', () => {
    expect(upsertLine('export B=1\nC=3\n', 'B', '2')).toBe('B=2\nC=3\n');
  });

  it('should change the last line for the key when the file has two, the one the reader uses', () => {
    expect(upsertLine('B=1\nC=3\nB=4\n', 'B', '2')).toBe('B=1\nC=3\nB=2\n');
  });

  it('should leave a line inside another key\'s quoted value alone when that line looks like the key', () => {
    expect(upsertLine("PORT=3000\nVERIFY_COMMANDS='echo ready\nPORT=7777\n'\n", 'PORT', '4000')).toBe("PORT=4000\nVERIFY_COMMANDS='echo ready\nPORT=7777\n'\n");
  });

  it('should replace every line of the last assignment when its quoted value spans several lines', () => {
    expect(upsertLine("VERIFY_COMMANDS=old\nVERIFY_COMMANDS='echo ready\nPORT=4999\n'\n", 'VERIFY_COMMANDS', 'echo-new')).toBe('VERIFY_COMMANDS=old\nVERIFY_COMMANDS=echo-new\n');
  });

  it('should skip lines inside double- and back-quoted values when they look like the key', () => {
    expect(upsertLine('PORT=1\nA="x\nPORT=2\n"\nB=`y\nPORT=3`\n', 'PORT', '9')).toBe('PORT=9\nA="x\nPORT=2\n"\nB=`y\nPORT=3`\n');
  });

  it('should change a KEY: value line when it is the last one for the key, as dotenv reads it', () => {
    expect(upsertLine('DECISION_URL=https://b.example\nDECISION_URL: https://a.example\n', 'DECISION_URL', 'https://n.example')).toBe('DECISION_URL=https://b.example\nDECISION_URL=https://n.example\n');
  });

  it('should keep the other line endings when the file uses CRLF', () => {
    expect(upsertLine('PORT=1\r\nLOG_LEVEL=info\r\n', 'PORT', '9')).toBe('PORT=9\r\nLOG_LEVEL=info\r\n');
  });

  it('should keep the comment and blank lines after the setting when it changes it', () => {
    expect([
      upsertLine('PORT=1\n# keep this comment\nLOG_LEVEL=info\n', 'PORT', '9'),
      upsertLine('PORT=1\n\n# c', 'PORT', '9'),
      upsertLine("PORT='1'\n# c", 'PORT', '9'),
      upsertLine('PORT=\n# c', 'PORT', '9'),
      upsertLine('PORT=1\r\n# c\r\n\r\nA=2\r\n', 'PORT', '9'),
      upsertLine('PORT: 1\n# c\n', 'PORT', '9'),
      upsertLine('PORT=1 # same line\n\n# c\n', 'PORT', '9'),
    ]).toEqual(['PORT=9\n# keep this comment\nLOG_LEVEL=info\n', 'PORT=9\n\n# c\n', 'PORT=9\n# c\n', 'PORT=9\n# c\n', 'PORT=9\r\n# c\r\n\r\nA=2\r\n', 'PORT=9\n# c\n', 'PORT=9\n\n# c\n']);
  });

  it('should change only the lines of the settings it changes when the file is a copy of .env.example', () => {
    const example = fs.readFileSync(path.join(__dirname, '../../.env.example'), 'utf8');

    const changed = removeLine(upsertLine(example, 'SHUTDOWN_TIMEOUT_MS', '30000'), 'FACTORY_DEFINITION').text;

    expect(changed).toBe(example.replace('\nSHUTDOWN_TIMEOUT_MS=25000\n', '\nSHUTDOWN_TIMEOUT_MS=30000\n').replace('\nFACTORY_DEFINITION=\n', '\n'));
    expect(changed.split('\n').length).toBe(example.split('\n').length - 1);
  });
});

describe('DOTENV_LINE', () => {
  it('should be the same pattern as the installed dotenv when dotenv is updated', () => {
    const main = fs.readFileSync(createRequire(__filename).resolve('dotenv'), 'utf8');

    expect(main).toContain(`const LINE = /${DOTENV_LINE.source}/mg`);
  });
});

describe('dotenvAssignments', () => {
  it('should find the same assignments as dotenv\'s own pattern when the file mixes blank runs, comments, quotes and other lines', () => {
    const differing = makeDotenvTexts(84, 3000).filter((text) => JSON.stringify(summariseMatches(dotenvAssignments(text))) !== JSON.stringify(dotenvMatchesOracle(text)));

    expect(differing).toEqual([]);
  });

  it('should find the assignment after a long run of blank lines when the run is followed by one', () => {
    expect(summariseMatches(dotenvAssignments('# c\n\n  \n\nPORT=1\n'))).toEqual([{ index: 4, text: '\n  \n\nPORT=1\n', key: 'PORT', value: '1', indices: [[4, 16], [9, 13], [14, 15]] }]);
  });

  it('should find nothing when the file holds only blank lines and lines that are not assignments', () => {
    expect([...dotenvAssignments('\n \n!!!\n\t\n# c\n\n')]).toEqual([]);
  });

  /** One million lines each, timed on their own, so a scan whose time grows with the square of the run fails loudly. */
  it.each([
    ['blank lines', '\n'.repeat(1_000_000)],
    ['blank Windows lines', '\r\n'.repeat(1_000_000)],
    ['lines of spaces', '   \n'.repeat(1_000_000)],
    ['blank lines after a comment', `PORT=1\n# c\n${'\n'.repeat(1_000_000)}`],
    ['blank lines before a line that is not an assignment', `PORT=1\n# c\n${'\n'.repeat(1_000_000)}!!!\n`],
    ['blank lines after an assignment', `PORT=1\n${'\n'.repeat(1_000_000)}`],
  ])('should change and remove a setting quickly when the file has a long run of %s', (_shape, text) => {
    const started = Date.now();
    upsertLine(text, 'LOG_LEVEL', 'info');
    removeLine(text, 'PORT');
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('removeLine', () => {
  it('should not touch a key that only shares a prefix when removing one', () => {
    expect(removeLine('PORT=1\nPORTAL=2\n', 'PORT')).toEqual({ text: 'PORTAL=2\n', removed: true });
  });

  it('should keep another key\'s quoted value whole when one of its lines looks like the key', () => {
    expect(removeLine("PORT=3000\nVERIFY_COMMANDS='echo ready\nPORT=7777\n'\n", 'PORT')).toEqual({ text: "VERIFY_COMMANDS='echo ready\nPORT=7777\n'\n", removed: true });
  });

  it('should remove every line of a value that spans several lines, and KEY: value lines too', () => {
    expect([removeLine("PORT=3000\nVERIFY_COMMANDS='echo ready\nPORT=7777\n'\n", 'VERIFY_COMMANDS'), removeLine('A=1\nPORT: 2\nexport PORT=3', 'PORT')]).toEqual([
      { text: 'PORT=3000\n', removed: true },
      { text: 'A=1\n', removed: true },
    ]);
  });

  it('should keep runs of blank, space-only and Windows blank lines around the setting when it removes or changes it', () => {
    expect([
      removeLine('# c\n\n \n\t\nPORT=1\n\n\n', 'PORT'),
      removeLine('# c\r\n\r\n\r\nPORT=1\r\n\r\n', 'PORT'),
      upsertLine('# c\n\n   \n!!!\n\n', 'PORT', '9'),
      upsertLine('\n\n\nPORT=1\n   \n# c\n\n', 'PORT', '9'),
    ]).toEqual([
      { text: '# c\n\n \n\t\n\n\n', removed: true },
      { text: '# c\r\n\r\n\r\n\r\n', removed: true },
      '# c\n\n   \n!!!\n\nPORT=9\n',
      '\n\n\nPORT=9\n   \n# c\n\n',
    ]);
  });

  it('should keep the comment and blank lines after the setting when it removes it', () => {
    expect([removeLine('PORT=1\n# keep this comment\nLOG_LEVEL=info\n', 'PORT'), removeLine('PORT=1\n\n# c', 'PORT'), removeLine("PORT='1'\n# c", 'PORT'), removeLine('PORT=\n# c', 'PORT'), removeLine('PORT=1\r\n# c\r\nA=2\r\n', 'PORT')]).toEqual([
      { text: '# keep this comment\nLOG_LEVEL=info\n', removed: true },
      { text: '\n# c\n', removed: true },
      { text: '# c\n', removed: true },
      { text: '# c\n', removed: true },
      { text: '# c\r\nA=2\r\n', removed: true },
    ]);
  });
});

describe('writeFileAtomic', () => {
  it('should leave no temp file behind and write owner-only when the write ends', () => {
    const context = makeMockCliContext();
    const file = path.join(context.cwd, 'nested', '.env');

    writeFileAtomic(file, 'PORT=1\n');

    expect(fs.readdirSync(path.dirname(file))).toEqual(['.env']);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
