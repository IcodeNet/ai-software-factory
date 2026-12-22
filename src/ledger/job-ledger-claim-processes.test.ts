import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SqliteJobLedger } from './job-ledger';

/**
 * `claimAeepClose` must take SQLite's write lock before it reads anything (`.immediate()`). One process cannot show the
 * difference, because two synchronous calls never interleave, so this runs two real processes on one ledger file.
 *
 * Without the immediate lock the claiming process reads, then tries to write while the other process still holds the lock.
 * That upgrade cannot wait (its read is already stale), so SQLite refuses it at once with "database is locked". With the
 * immediate lock the claiming process waits for the lock, then reads the other process's claim and refuses cleanly.
 * The order is forced by messages, not by luck: the claiming process is told to go, and only half a second later is the
 * holder told to commit. Half a second is far longer than the one read the claiming process needs to start.
 */
const KEY = createHash('sha256').update(JSON.stringify(['aeep-dispatch-v1', 'process-task', 1])).digest('hex');
const START_MS = 1_000;
const NOW_MS = START_MS + 600_000;
const CHILD = path.resolve(__dirname, 'claim-process-child.ts');
const ROOT = path.resolve(__dirname, '..', '..');

interface Child { process: ChildProcessWithoutNullStreams; lines: string[]; waitFor(line: (text: string) => boolean): Promise<string>; send(): void; exited: Promise<number | null> }

function start(mode: 'claim' | 'hold' | 'start' | 'revoke', db: string, pr: number | string, key = KEY, env: Record<string, string> = {}): Child {
  const child = spawn(process.execPath, ['--import', 'tsx', CHILD, mode, db, key, String(pr), String(NOW_MS)], { cwd: ROOT, stdio: 'pipe', env: { ...process.env, ...env } });
  const lines: string[] = [];
  const waiters: Array<{ match: (text: string) => boolean; resolve: (text: string) => void; reject: (error: Error) => void }> = [];
  let buffer = '';
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const text = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      lines.push(text);
      for (const waiter of waiters.filter(w => w.match(text))) { waiters.splice(waiters.indexOf(waiter), 1); waiter.resolve(text); }
    }
  });
  const exited = new Promise<number | null>(resolve => child.on('exit', code => {
    for (const waiter of waiters.splice(0)) waiter.reject(new Error(`child ${mode} exited (${code}) before the expected line. ${stderr}`));
    resolve(code);
  }));
  return { process: child, lines, exited, send: () => { child.stdin.write('go\n'); },
    waitFor: match => new Promise((resolve, reject) => {
      const seen = lines.find(match);
      if (seen !== undefined) { resolve(seen); return; }
      waiters.push({ match, resolve, reject });
    }) };
}

describe('AEEP close claim across real processes', () => {
  it('should wait for the write lock and refuse cleanly, not throw "database is locked", when another process is writing a claim', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-claim-procs-'));
    const db = path.join(dir, 'ledger.db');
    const children: Child[] = [];
    try {
      const setup = new SqliteJobLedger(db, { newId: () => 'job-1' });
      setup.reserveAeepDispatch({ taskId: 'process-task', fence: 1, payloadSha256: 'a'.repeat(64), key: KEY });
      const intent = { dispatchKey: KEY, payloadSha256: 'a'.repeat(64), jobId: 'job-1', repository: 'example/widgets', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };
      expect(setup.startAeepPrEffect(intent, 'process-task', 1, START_MS)).toBe('started');
      setup.endAeepPrEffect(KEY, START_MS + 1_000, 'completed');
      setup.close();

      // The claiming process opens the ledger first, so the lock below cannot get in the way of its start-up.
      const claimer = start('claim', db, 13);
      children.push(claimer);
      await claimer.waitFor(l => l === 'ready');
      const holder = start('hold', db, 12);
      children.push(holder);
      await holder.waitFor(l => l === 'locked');

      claimer.send();
      await claimer.waitFor(l => l === 'calling');
      await new Promise(resolve => setTimeout(resolve, 500));
      holder.send();
      await holder.waitFor(l => l === 'committed');

      const answer = JSON.parse(await claimer.waitFor(l => l.startsWith('{'))) as unknown;
      expect(answer).toEqual({ kind: 'refused', reason: 'live-claim' });
      expect(await Promise.all([claimer.exited, holder.exited])).toEqual([0, 0]);

      const check = new SqliteJobLedger(db);
      expect(check.readAeepCloseClaim(KEY, 12)).toMatchObject({ generation: 1, state: 'held' });
      expect(check.readAeepCloseClaim(KEY, 13)).toBeUndefined();
      check.close();
    } finally {
      for (const child of children) child.process.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * `startAeepPrEffect` must also take the write lock before it reads (`.immediate()`, ADR 0143). Here a second process
 * revokes the task's fence while holding the lock. With the immediate lock the starting process waits, then sees the
 * revocation and answers `fenced`. With a deferred transaction it reads the fence as current, then fails at its first
 * write with "database is locked": no effect starts either way, but the answer is not the one the ADR promises.
 */
describe('AEEP pull-request effect start across real processes', () => {
  it('should wait for the write lock and answer fenced, not throw, when another process revokes the fence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-start-procs-'));
    const db = path.join(dir, 'ledger.db');
    const children: Child[] = [];
    const taskHash = createHash('sha256').update(JSON.stringify(['aeep-task-v1', 'process-task'])).digest('hex');
    try {
      const setup = new SqliteJobLedger(db, { newId: () => 'job-1' });
      setup.reserveAeepDispatch({ taskId: 'process-task', fence: 1, payloadSha256: 'a'.repeat(64), key: KEY });
      setup.close();
      const intent = { dispatchKey: KEY, payloadSha256: 'a'.repeat(64), jobId: 'job-1', repository: 'example/widgets', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };

      const starter = start('start', db, 'process-task', KEY, { AEEP_START_INTENT: JSON.stringify(intent) });
      children.push(starter);
      await starter.waitFor(l => l === 'ready');
      const revoker = start('revoke', db, '_', taskHash);
      children.push(revoker);
      await revoker.waitFor(l => l === 'locked');

      starter.send();
      await starter.waitFor(l => l === 'calling');
      await new Promise(resolve => setTimeout(resolve, 500));
      revoker.send();
      await revoker.waitFor(l => l === 'committed');

      const answer = JSON.parse(await starter.waitFor(l => l.startsWith('{'))) as unknown;
      expect(answer).toEqual({ answer: 'fenced' });
      expect(await Promise.all([starter.exited, revoker.exited])).toEqual([0, 0]);
    } finally {
      for (const child of children) child.process.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
