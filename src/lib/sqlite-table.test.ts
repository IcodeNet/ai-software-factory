import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { tableExists } from './sqlite-table';

describe('tableExists', () => {
  const db = new Database(':memory:');
  afterEach(() => db.exec('DROP TABLE IF EXISTS present'));

  it('should report a table that was created', () => {
    db.exec('CREATE TABLE present (id INTEGER)');

    expect(tableExists(db, 'present')).toBe(true);
  });

  it('should not report a table that was never created', () => {
    expect(tableExists(db, 'absent')).toBe(false);
  });
});
