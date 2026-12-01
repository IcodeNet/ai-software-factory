import { describe, expect, it } from 'vitest';
import { parseFix, stepsFor, subtitleFor } from './fix-help';

describe('parseFix', () => {
  it('should return the whole line as the command when there is no note', () => {
    expect(parseFix('npm run factory -- doctor')).toEqual({ command: 'npm run factory -- doctor', note: '' });
  });

  it('should split the command from its note at a gap followed by a hash', () => {
    expect(parseFix('npm run dev   # then restart the gateway')).toEqual({ command: 'npm run dev', note: 'then restart the gateway' });
  });

  it('should keep a hash inside a quoted value in the command', () => {
    expect(parseFix("echo 'a #b'")).toEqual({ command: "echo 'a #b'", note: '' });
  });

  it('should read an or-alternative as a second command with its own label', () => {
    const parsed = parseFix('npm run factory -- config set REPO_PATH=/p   # or let the factory clone it: npm run factory -- config set REPO_URL=https://example.com/r.git');

    expect(parsed.command).toBe('npm run factory -- config set REPO_PATH=/p');
    expect(parsed.alternative).toEqual({ label: 'let the factory clone it', command: 'npm run factory -- config set REPO_URL=https://example.com/r.git' });
  });

  it('should trim spaces around the line', () => {
    expect(parseFix('  git status  ').command).toBe('git status');
  });
});

describe('subtitleFor', () => {
  it('should say one command fixes it when there is one way', () => {
    expect(subtitleFor('npm run factory -- doctor')).toMatch(/^Run one command in a terminal\. Press \(i\)/);
  });

  it('should name the second way when the line offers an alternative', () => {
    expect(subtitleFor('a b   # or do it the other way: npm run x')).toBe('Two ways to fix this: run the first command, or do it the other way. Press (i) to read the steps and copy either.');
  });

  it('should repeat the note in plain words when the line has one', () => {
    expect(subtitleFor('npm run dev   # then restart the gateway')).toBe('Run one command in a terminal. Then restart the gateway. Press (i) to read the steps and copy it.');
  });

  it('should admit no fix is known when the line is empty', () => {
    expect(subtitleFor('   ')).toMatch(/No fix is known/);
  });
});

describe('stepsFor', () => {
  it('should give the four steps with the note as the third when the line has a note', () => {
    expect(stepsFor('npm run dev   # then restart the gateway')).toEqual([
      'Open a terminal in the factory folder.',
      'Press Copy, paste the command and press Enter.',
      'Then restart the gateway.',
      'Come back to this page and press Refresh or Re-run.',
    ]);
  });

  it('should give three steps when the line has no note', () => {
    expect(stepsFor('git status')).toHaveLength(3);
  });
});
