import type Database from 'better-sqlite3';

/** A read-only store may open a file that no writer has created its table in yet. */
export function tableExists(db: Database.Database, name: string): boolean {
  return db.prepare<[string], { found: number }>("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}
