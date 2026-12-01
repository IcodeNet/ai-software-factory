import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { redactGateText } from '../gate/redact';
import type { JournalMode } from '../memory/sqlite-store';

/** Additive only, like the other tables in this file: never renamed or dropped, so old databases keep opening. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS event_fingerprints (
    fingerprint TEXT PRIMARY KEY,
    first_event_id TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    duplicates INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS event_fingerprints_expires ON event_fingerprints (expires_at_ms);
`;

/** A generic-json sender may write its own fingerprint text, so it is masked like any other stored text. Plain ids pass through unchanged. */
export function storedFingerprint(fingerprint: string): string {
  return redactGateText(fingerprint);
}

export type ClaimResult = { duplicate: false } | { duplicate: true; firstEventId: string; firstSeenAt: string; duplicates: number };

/** Remembers fingerprints for a window, so an alert storm starts one run, not hundreds. */
export interface DedupeStore {
  /** Records the fingerprint when it is new or its window has passed; otherwise reports the first event that held it. */
  claim(fingerprint: string, eventId: string): ClaimResult;
  /** True when the fingerprint is held and its window has not passed. Changes nothing, so a dry run can ask. */
  seen(fingerprint: string): boolean;
  /** Forgets a fingerprint, so a job that could not be finished is tried again next time. */
  release(fingerprint: string): void;
  purgeExpired(): number;
  close(): void;
}

export interface DedupeOptions {
  windowMinutes: number;
  journalMode?: JournalMode;
  now?: () => Date;
}

interface FingerprintRow {
  first_event_id: string;
  first_seen_at: string;
  expires_at_ms: number;
  duplicates: number;
}

/** Shares the gateway's SQLite file. The check and the write run in one transaction, so two copies cannot both win. */
export class SqliteDedupeStore implements DedupeStore {
  private readonly db: Database.Database;
  private readonly now: () => Date;
  private readonly windowMs: number;
  private readonly claimTx: (fingerprint: string, eventId: string) => ClaimResult;

  constructor(dbPath: string, options: DedupeOptions) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.now = options.now ?? (() => new Date());
    this.windowMs = options.windowMinutes * 60_000;
    const select = this.db.prepare<[string], FingerprintRow>('SELECT first_event_id, first_seen_at, expires_at_ms, duplicates FROM event_fingerprints WHERE fingerprint = ?');
    const bump = this.db.prepare<[string]>('UPDATE event_fingerprints SET duplicates = duplicates + 1 WHERE fingerprint = ?');
    const upsert = this.db.prepare<[string, string, string, number]>(
      `INSERT INTO event_fingerprints (fingerprint, first_event_id, first_seen_at, expires_at_ms, duplicates) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT (fingerprint) DO UPDATE SET first_event_id = excluded.first_event_id, first_seen_at = excluded.first_seen_at, expires_at_ms = excluded.expires_at_ms, duplicates = 0`,
    );
    this.claimTx = this.db.transaction((fingerprint: string, eventId: string): ClaimResult => {
      const at = this.now();
      const row = select.get(fingerprint);
      if (row && row.expires_at_ms > at.getTime()) {
        bump.run(fingerprint);
        return { duplicate: true, firstEventId: row.first_event_id, firstSeenAt: row.first_seen_at, duplicates: row.duplicates + 1 };
      }
      upsert.run(fingerprint, eventId, at.toISOString(), at.getTime() + this.windowMs);
      return { duplicate: false };
    });
  }

  claim(fingerprint: string, eventId: string): ClaimResult {
    return this.claimTx(storedFingerprint(fingerprint), eventId);
  }

  seen(fingerprint: string): boolean {
    const row = this.db.prepare<[string], { expires_at_ms: number }>('SELECT expires_at_ms FROM event_fingerprints WHERE fingerprint = ?').get(storedFingerprint(fingerprint));
    return row !== undefined && row.expires_at_ms > this.now().getTime();
  }

  release(fingerprint: string): void {
    this.db.prepare<[string]>('DELETE FROM event_fingerprints WHERE fingerprint = ?').run(storedFingerprint(fingerprint));
  }

  purgeExpired(): number {
    return this.db.prepare<[number]>('DELETE FROM event_fingerprints WHERE expires_at_ms <= ?').run(this.now().getTime()).changes;
  }

  close(): void {
    this.db.close();
  }
}
