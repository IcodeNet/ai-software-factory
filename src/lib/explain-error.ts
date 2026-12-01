/** Plain sentence and the way out for each system error code a startup can hit. */
const SYSTEM_ERRORS: Readonly<Record<string, string>> = {
  ENOSPC: 'the disk is full. Free some space, then start again.',
  EROFS: 'the folder is read-only. Point the setting at a writable folder.',
  EACCES: 'permission denied. Give the user running the factory write access to that folder, or choose another folder.',
  EPERM: 'the operation is not permitted. Check the owner and permissions of that path.',
  EEXIST: 'a file already exists where a folder is needed. Remove or move that file, or choose another path.',
  ENOTDIR: 'part of the path is a file, not a folder. Check the path in the setting.',
  EISDIR: 'the path is a folder where a file is needed. Check the path in the setting.',
  EMFILE: 'too many files are open. Raise the open-file limit (ulimit -n) and start again.',
  EDQUOT: 'the disk quota is used up. Free some space or ask for more.',
  ENOENT: 'a file or folder was not found. Check the path in the setting.',
  SQLITE_CANTOPEN: 'the database file cannot be opened. Check that its folder exists and is writable (SQLITE_DB_PATH).',
  SQLITE_READONLY: 'the database is read-only. Check the file and its folder permissions (SQLITE_DB_PATH).',
  SQLITE_FULL: 'the disk is full, so the database cannot grow. Free some space, then start again.',
  SQLITE_BUSY: 'the database is locked by another process. Stop the other factory process, then start again.',
  SQLITE_CORRUPT: 'the database file is damaged. Restore it from a backup or move it aside to start fresh.',
};

/**
 * One line a person can act on for a failure the code did not expect, or undefined when the error is not a known
 * system error. The result never contains the original message, so a path or value inside it cannot leak.
 */
export function explainSystemError(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
  if (code === undefined) return undefined;
  const advice = SYSTEM_ERRORS[code];
  return advice === undefined ? undefined : `${code}: ${advice}`;
}
