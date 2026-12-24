/**
 * A helper for `job-ledger-claim-processes.test.ts`, run as its own operating-system process. It is not part of the gateway.
 *
 *   claim <db> <key> <pr> <nowMs>   open the ledger, say "ready", wait for a line on stdin, say "calling", claim, print the answer as JSON
 *   hold  <db> <key> <pr> <nowMs>   take the database's write lock, say "locked", wait for a line on stdin, write a claim row, commit
 *   start <db> <key> <task> <nowMs> open the ledger, say "ready", wait for a line, say "calling", start the pull-request effect
 *                                   (intent in the AEEP_START_INTENT environment variable, as JSON), print the answer as JSON
 *   revoke <db> <taskHash> _ _      take the write lock, say "locked", wait for a line, revoke fence 1 for the task, commit
 *   grant <db> <taskHash> _ _       take the write lock, say "locked", wait for a line, write generation 2 as the highest seen straight
 *                                   into aeep_fence (not through the inbound route or the grant intake), commit
 *   settle <db> <key> _ <nowMs>     open the ledger, say "ready", wait for a line, say "calling", settle the key from an observer read
 *                                   that found no pull request at <nowMs>, print the answer as JSON
 *   bind  <db> <key> <pr> _         take the write lock, say "locked", wait for a line, bind pull request <pr> to the key, commit
 *   clear <db> <key> _ <nowMs>      take the write lock, say "locked", wait for a line, write an operator clearance row for the key
 *                                   straight into aeep_hold_clearance (not through clearAeepHold), commit
 *   bindpr <db> <key> <pr> _        open the ledger, say "ready", wait for a line, say "calling", bind pull request <pr> through
 *                                   bindAeepPullRequest (intent in AEEP_START_INTENT, as JSON), print the answer as JSON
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
  } else if (mode === 'start') {
    const ledger = new SqliteJobLedger(db);
    const intent = JSON.parse(process.env.AEEP_START_INTENT ?? '{}') as Parameters<SqliteJobLedger['startAeepPrEffect']>[0];
    say('ready');
    await nextLine();
    say('calling');
    try {
      say(JSON.stringify({ answer: ledger.startAeepPrEffect(intent, pr, 1, Number(now)) }));
    } catch (error) {
      say(JSON.stringify({ threw: error instanceof Error ? error.message : 'unknown' }));
    }
    ledger.close();
  } else if (mode === 'revoke') {
    const raw = new Database(db);
    raw.pragma('busy_timeout = 5000');
    raw.exec('BEGIN IMMEDIATE');
    say('locked');
    await nextLine();
    raw.prepare('INSERT INTO aeep_fence (task_hash, highest_fence, revoked_through) VALUES (?, 1, 1) ON CONFLICT(task_hash) DO UPDATE SET revoked_through = 1')
      .run(key);
    raw.exec('COMMIT');
    say('committed');
    raw.close();
  } else if (mode === 'grant') {
    const raw = new Database(db);
    raw.pragma('busy_timeout = 5000');
    raw.exec('BEGIN IMMEDIATE');
    say('locked');
    await nextLine();
    // A direct fence write: the row `observeAeepGrant` would raise, written by hand so this process can hold the lock while it waits.
    raw.prepare('INSERT INTO aeep_fence (task_hash, highest_fence, revoked_through) VALUES (?, 2, 0) ON CONFLICT(task_hash) DO UPDATE SET highest_fence = MAX(highest_fence, 2)')
      .run(key);
    raw.exec('COMMIT');
    say('committed');
    raw.close();
  } else if (mode === 'settle') {
    const ledger = new SqliteJobLedger(db);
    say('ready');
    await nextLine();
    say('calling');
    try {
      say(JSON.stringify(ledger.settleAeepEffect(key, { source: 'observer', observedAtMs: Number(now), pullRequests: [] }, Number(now), 600_000)));
    } catch (error) {
      say(JSON.stringify({ threw: error instanceof Error ? error.message : 'unknown' }));
    }
    ledger.close();
  } else if (mode === 'bind') {
    const raw = new Database(db);
    raw.pragma('busy_timeout = 5000');
    raw.exec('BEGIN IMMEDIATE');
    say('locked');
    await nextLine();
    raw.prepare("UPDATE job_ledger SET dispatch_pr_identity_hash = 'identity', dispatch_pr_binding_hash = 'binding', dispatch_pr_number = ? WHERE dispatch_key = ?").run(Number(pr), key);
    raw.exec('COMMIT');
    say('committed');
    raw.close();
  } else if (mode === 'clear') {
    const raw = new Database(db);
    raw.pragma('busy_timeout = 5000');
    raw.exec('BEGIN IMMEDIATE');
    say('locked');
    await nextLine();
    raw.prepare("INSERT INTO aeep_hold_clearance (dispatch_key, operator, reason, cleared_at_ms) VALUES (?, 'ops-amy', 'invented reason', ?)").run(key, Number(now));
    raw.exec('COMMIT');
    say('committed');
    raw.close();
  } else if (mode === 'bindpr') {
    const ledger = new SqliteJobLedger(db);
    const intent = JSON.parse(process.env.AEEP_START_INTENT ?? '{}') as Parameters<SqliteJobLedger['startAeepPrEffect']>[0];
    say('ready');
    await nextLine();
    say('calling');
    try {
      say(JSON.stringify({ answer: ledger.bindAeepPullRequest({ ...intent, pullRequestNumber: Number(pr) }) }));
    } catch (error) {
      say(JSON.stringify({ threw: error instanceof Error ? error.message : 'unknown' }));
    }
    ledger.close();
  } else {
    throw new Error('unknown mode');
  }
}

void main().then(() => process.exit(0), error => { process.stderr.write(`${error instanceof Error ? error.message : 'failed'}\n`); process.exit(1); });
