/**
 * A helper for `job-ledger-claim-processes.test.ts`, run as its own operating-system process. It is not part of the gateway.
 *
 *   claim <db> <key> <pr> <nowMs>   open the ledger, say "ready", wait for a line on stdin, say "calling", claim, print the answer as JSON
 *   hold  <db> <key> <pr> <nowMs>   take the database's write lock, say "locked", wait for a line on stdin, write a claim row, commit
 *
 * Output is one word or one JSON line per message. Invented values only.
 */
import Database from 'better-sqlite3';
import readline from 'node:readline';
import { SqliteJobLedger } from './job-ledger';

const [mode, db, key, pr, now] = process.argv.slice(2) as [string, string, string, string, string];
const say = (text: string): void => { process.stdout.write(`${text}\n`); };
const nextLine = (): Promise<void> => new Promise(resolve => {
  const lines = readline.createInterface({ input: process.stdin });
  lines.once('line', () => { lines.close(); resolve(); });
});

async function main(): Promise<void> {
  if (mode === 'claim') {
    const ledger = new SqliteJobLedger(db);
    say('ready');
    await nextLine();
    say('calling');
    try {
      say(JSON.stringify(ledger.claimAeepClose(key, Number(pr), Number(now), 600_000, 600_000)));
    } catch (error) {
      say(JSON.stringify({ threw: error instanceof Error ? error.message : 'unknown' }));
    }
    ledger.close();
  } else if (mode === 'hold') {
    const raw = new Database(db);
    raw.pragma('busy_timeout = 5000');
    raw.exec('BEGIN IMMEDIATE');
    say('locked');
    await nextLine();
    raw.prepare("INSERT INTO aeep_close_claim (dispatch_key, pull_request_number, generation, state, claimed_at_ms, settled_at_ms) VALUES (?, ?, 1, 'held', ?, NULL)")
      .run(key, Number(pr), Number(now));
    raw.exec('COMMIT');
    say('committed');
    raw.close();
  } else {
    throw new Error('unknown mode');
  }
}

void main().then(() => process.exit(0), error => { process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`); process.exit(1); });
