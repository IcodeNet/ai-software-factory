import { describe, expect, it } from 'vitest';
import { explainSystemError } from './explain-error';

const withCode = (code: string, message = 'raw'): Error => Object.assign(new Error(message), { code });

describe('explainSystemError', () => {
  it.each([
    ['ENOSPC', 'ENOSPC: the disk is full. Free some space, then start again.'],
    ['EROFS', 'EROFS: the folder is read-only. Point the setting at a writable folder.'],
    ['EACCES', 'EACCES: permission denied. Give the user running the factory write access to that folder, or choose another folder.'],
    ['EEXIST', 'EEXIST: a file already exists where a folder is needed. Remove or move that file, or choose another path.'],
    ['SQLITE_CANTOPEN', 'SQLITE_CANTOPEN: the database file cannot be opened. Check that its folder exists and is writable (SQLITE_DB_PATH).'],
    ['SQLITE_BUSY', 'SQLITE_BUSY: the database is locked by another process. Stop the other factory process, then start again.'],
  ])('should give a plain sentence and the way out when the code is %s', (code, sentence) => {
    expect(explainSystemError(withCode(code))).toBe(sentence);
  });

  it('should never repeat the original message when the code is known', () => {
    expect(explainSystemError(withCode('EACCES', "permission denied, mkdir '/secret/path/sk-invented-marker'"))).not.toContain('sk-invented-marker');
  });

  it('should return undefined when the code is not one the table knows', () => {
    expect(explainSystemError(withCode('EWHATEVER'))).toBeUndefined();
  });

  it('should return undefined when the error has no code', () => {
    expect(explainSystemError(new Error('plain'))).toBeUndefined();
  });

  it('should return undefined when the thrown value is not an object', () => {
    expect(explainSystemError('oops')).toBeUndefined();
  });
});
