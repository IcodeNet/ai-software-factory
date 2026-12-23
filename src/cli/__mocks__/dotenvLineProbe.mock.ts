import { seededRandom } from '../../events/__mocks__/redactionProbe.mock';
import { DOTENV_LINE } from '../env-file';

/**
 * A generator and its oracle for the seeded property test of `dotenvAssignments`: settings files built from a fixed
 * starting number (the seed), so every run builds the same files and a failure can be repeated. Property-test
 * generators and oracles under `__mocks__` are an accepted exception to "no logic in tests": the test itself only
 * compares their output.
 */
const PIECES = [
  '\n',
  '\n',
  '\n\n\n',
  '   \n',
  '\t\n',
  ' \n',
  '\u2028',
  '\u00a0\n',
  '# a comment\n',
  '  # an indented comment\n',
  'PORT=3000\n',
  'PORT=3000',
  'export LOG_LEVEL=info\n',
  'LOG_LEVEL: debug\n',
  'LOG_LEVEL:debug\n',
  'A.B-C=x # tail\n',
  "VERIFY_COMMANDS='echo ready\n\n   \nPORT=7777\n'\n",
  'MESSAGE="line one\n\nline two"\n',
  'NOTE=`a\n \n b`\n',
  "OPEN='never closed\n",
  'not an assignment\n',
  '!!!\n',
  '=no key\n',
  'KEY_ONLY\n',
  'EMPTY=\n',
  '   INDENTED = spaced  \n',
];

export function makeDotenvTexts(seed: number, count: number): string[] {
  const next = seededRandom(seed);
  return Array.from({ length: count }, () => Array.from({ length: 1 + Math.floor(next() * 12) }, () => PIECES[Math.floor(next() * PIECES.length)]).join(''));
}

/** Where each match starts, its text, key and value, and the group offsets. */
export function summariseMatches(matches: Iterable<RegExpMatchArray>): unknown[] {
  return [...matches].map((match) => ({ index: match.index, text: match[0], key: match[1], value: match[2], indices: match.indices }));
}

/** What `String.prototype.matchAll` with dotenv's own pattern finds, the way dotenv itself reads a file. */
export function dotenvMatchesOracle(text: string): unknown[] {
  return summariseMatches(text.matchAll(DOTENV_LINE));
}
