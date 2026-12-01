import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JournalMode } from '../memory/sqlite-store';

/** Additive only. Neither the id nor the body is stored: only hashes, so the table holds nothing a sender wrote. */
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS delivery_ids (
    id_hash TEXT PRIMARY KEY,
    first_seen_at TEXT NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    body_hash TEXT
  );
  CREATE INDEX IF NOT EXISTS delivery_ids_expires ON delivery_ids (expires_at_ms);
`;

/** The source is part of the hash, so two vendors that reuse an id format can never collide. */
export function hashDeliveryId(source: string, deliveryId: string): string {
  return createHash('sha256').update(`${source}\u0000${deliveryId}`, 'utf8').digest('hex');
}

export function hashDeliveryBody(body: Buffer): string {
  return createHash('sha256').update(body).digest('hex');
}

/** `duplicate` is a retry of the same delivery. `conflict` is the same id carrying a different body. */
export type DeliveryCheck = 'new' | 'duplicate' | 'conflict';

/** Remembers delivery ids for a TTL, so a sender's retry after a 2xx is answered without running the work again. */
export interface DeliveryIdStore {
  check(source: string, deliveryId: string, body: Buffer): DeliveryCheck;
  /** Call only after the delivery was accepted; a refused delivery must stay retryable. */
  remember(source: string, deliveryId: string, body: Buffer): void;
  purgeExpired(): number;
  close(): void;
}

export interface DeliveryIdOptions {
  ttlMinutes: number;
  journalMode?: JournalMode;
  now?: () => Date;
}

export class SqliteDeliveryIdStore implements DeliveryIdStore {
  private readonly db: Database.Database;
  private readonly now: () => Date;
  private readonly ttlMs: number;

  constructor(dbPath: string, options: DeliveryIdOptions) {
    if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma(`journal_mode = ${options.journalMode ?? 'WAL'}`);
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(SCHEMA);
    this.addBodyHashColumn();
    this.now = options.now ?? (() => new Date());
    this.ttlMs = options.ttlMinutes * 60_000;
  }

  /** A table made before bodies were hashed lacks the column. */
  private addBodyHashColumn(): void {
    const columns = this.db.pragma('table_info(delivery_ids)') as Array<{ name: string }>;
    const hasColumn = columns.map((column) => column.name).includes('body_hash');
    if (!hasColumn) this.db.exec('ALTER TABLE delivery_ids ADD COLUMN body_hash TEXT');
  }

  check(source: string, deliveryId: string, body: Buffer): DeliveryCheck {
    const row = this.db.prepare<[string, number], { body_hash: string | null }>('SELECT body_hash FROM delivery_ids WHERE id_hash = ? AND expires_at_ms > ?').get(hashDeliveryId(source, deliveryId), this.now().getTime());
    if (row === undefined) return 'new';
    // A row from before bodies were hashed cannot be compared, so it counts as the retry it most likely is.
    if (row.body_hash === null) return 'duplicate';
    return row.body_hash === hashDeliveryBody(body) ? 'duplicate' : 'conflict';
  }

  remember(source: string, deliveryId: string, body: Buffer): void {
    const at = this.now();
    this.db
      .prepare('INSERT INTO delivery_ids (id_hash, first_seen_at, expires_at_ms, body_hash) VALUES (?, ?, ?, ?) ON CONFLICT (id_hash) DO UPDATE SET first_seen_at = excluded.first_seen_at, expires_at_ms = excluded.expires_at_ms, body_hash = excluded.body_hash')
      .run(hashDeliveryId(source, deliveryId), at.toISOString(), at.getTime() + this.ttlMs, hashDeliveryBody(body));
  }

  purgeExpired(): number {
    return this.db.prepare<[number]>('DELETE FROM delivery_ids WHERE expires_at_ms <= ?').run(this.now().getTime()).changes;
  }

  close(): void {
    this.db.close();
  }
}
