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

function start(mode: 'claim' | 'hold' | 'start' | 'revoke' | 'grant' | 'settle' | 'bind' | 'clear' | 'bindpr', db: string, pr: number | string, key = KEY, env: Record<string, string> = {}): Child {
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

/**
 * A newer generation written to the fence by another process must fence a start for the older one (issue #105, "Grant
 * intake wired to AEEP"). The other process writes `aeep_fence` directly, the row `observeAeepGrant` raises; it does not
 * go through the inbound route or the grant intake. The start is told to go while that process holds the write lock, and
 * the lock is released half a second later, which makes it likely, but does not prove, that the start was waiting on it.
 * What the test asserts is the outcome: the start answers `fenced`, not an error, and no effect row is written.
 */
describe('AEEP grant intake against an effect start across real processes', () => {
  it('should answer fenced and write no effect row when another process holding the write lock writes a newer generation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-grant-procs-'));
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
      const granter = start('grant', db, '_', taskHash);
      children.push(granter);
      await granter.waitFor(l => l === 'locked');

      starter.send();
      await starter.waitFor(l => l === 'calling');
      await new Promise(resolve => setTimeout(resolve, 500));
      granter.send();
      await granter.waitFor(l => l === 'committed');

      const answer = JSON.parse(await starter.waitFor(l => l.startsWith('{'))) as unknown;
      expect(answer).toEqual({ answer: 'fenced' });
      expect(await Promise.all([starter.exited, granter.exited])).toEqual([0, 0]);

      const check = new SqliteJobLedger(db);
      expect(check.readAeepEffect(KEY)).toBeUndefined();
      expect(check.readAeepFence('process-task', 1)).toBe('stale');
      expect(check.readAeepFence('process-task', 2)).toBe('ok');
      check.close();
    } finally {
      for (const child of children) child.process.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * `settleAeepEffect` must take the write lock before it reads (issue #105). Here the observer binds a pull request to the
 * held key in a second process while holding the lock, racing a settlement from an observer read that found nothing.
 * With the immediate lock the settling process waits, then sees the binding and refuses as `bound`, so a hold is never
 * settled as "did not land" for a key that has a bound pull request. With a deferred transaction it reads the key as
 * unbound and then fails at its first write with "database is locked".
 */
describe('AEEP hold settlement across real processes', () => {
  it('should wait for the write lock and refuse as bound, not throw, when another process binds the key', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-settle-procs-'));
    const db = path.join(dir, 'ledger.db');
    const children: Child[] = [];
    try {
      const setup = new SqliteJobLedger(db, { newId: () => 'job-1' });
      setup.reserveAeepDispatch({ taskId: 'process-task', fence: 1, payloadSha256: 'a'.repeat(64), key: KEY });
      const intent = { dispatchKey: KEY, payloadSha256: 'a'.repeat(64), jobId: 'job-1', repository: 'example/widgets', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };
      expect(setup.startAeepPrEffect(intent, 'process-task', 1, START_MS)).toBe('started');
      setup.endAeepPrEffect(KEY, START_MS + 1_000, 'revoked');
      expect(setup.revokeAeepFence('process-task', 1, 'nonce-1', START_MS + 1_000).effect).toBe('effect-may-be-in-flight');
      setup.close();

      const settler = start('settle', db, '_');
      children.push(settler);
      await settler.waitFor(l => l === 'ready');
      const binder = start('bind', db, 7);
      children.push(binder);
      await binder.waitFor(l => l === 'locked');

      settler.send();
      await settler.waitFor(l => l === 'calling');
      await new Promise(resolve => setTimeout(resolve, 500));
      binder.send();
      await binder.waitFor(l => l === 'committed');

      const answer = JSON.parse(await settler.waitFor(l => l.startsWith('{'))) as unknown;
      expect(answer).toEqual({ kind: 'refused', reason: 'bound' });
      expect(await Promise.all([settler.exited, binder.exited])).toEqual([0, 0]);
      const check = new SqliteJobLedger(db);
      expect(check.readAeepSettlement(KEY)).toBeUndefined();
      check.close();
    } finally {
      for (const child of children) child.process.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

/**
 * `bindAeepPullRequest` stores how many operator clearances stood on the key when it bound (issue #105, "Operator recovery
 * for a reassignment hold"), and it must count them inside its own immediate transaction. Here a second process writes a
 * clearance row straight into `aeep_hold_clearance` while holding the write lock, and the other process is told to bind
 * meanwhile. The lock is released half a second later, which makes it likely, but does not prove, that the bind waited.
 * What the test asserts is the outcome: the bind succeeds, counts the clearance committed before it, and so a later open
 * listing of the bound pull request brings the hold back instead of being left out as seen by the person.
 */
describe('AEEP binding against an operator clearance across real processes', () => {
  it('should count a clearance committed by another process before the bind, so the bound pull request listed open brings the hold back', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-bind-clear-procs-'));
    const db = path.join(dir, 'ledger.db');
    const children: Child[] = [];
    const intent = { dispatchKey: KEY, payloadSha256: 'a'.repeat(64), jobId: 'job-1', repository: 'example/widgets', baseSha: 'b'.repeat(40), headSha: 'c'.repeat(40) };
    try {
      const setup = new SqliteJobLedger(db, { newId: () => 'job-1' });
      setup.reserveAeepDispatch({ taskId: 'process-task', fence: 1, payloadSha256: 'a'.repeat(64), key: KEY });
      expect(setup.startAeepPrEffect(intent, 'process-task', 1, START_MS)).toBe('started');
      setup.endAeepPrEffect(KEY, START_MS + 1_000, 'revoked');
      setup.revokeAeepFence('process-task', 1, 'nonce-1', START_MS + 1_000);
      expect(setup.clearAeepHold('job-1', 'ops-amy', 'checked the head by hand', NOW_MS, 600_000)).toMatchObject({ kind: 'cleared' });
      setup.close();

      const binder = start('bindpr', db, 7, KEY, { AEEP_START_INTENT: JSON.stringify(intent) });
      children.push(binder);
      await binder.waitFor(l => l === 'ready');
      const clearer = start('clear', db, '_');
      children.push(clearer);
      await clearer.waitFor(l => l === 'locked');

      binder.send();
      await binder.waitFor(l => l === 'calling');
      await new Promise(resolve => setTimeout(resolve, 500));
      clearer.send();
      await clearer.waitFor(l => l === 'committed');

      const answer = JSON.parse(await binder.waitFor(l => l.startsWith('{'))) as unknown;
      expect(answer).toEqual({ answer: 'bound' });
      expect(await Promise.all([binder.exited, clearer.exited])).toEqual([0, 0]);

      const check = new SqliteJobLedger(db);
      expect(check.recordAeepOpenObservation(KEY, 7, NOW_MS + 1, NOW_MS + 2)).toEqual({ kind: 'contradicts-settlement', outcome: 'cleared-by-operator', jobId: 'job-1' });
      expect(check.statusAeepDispatch('job-1')?.revokedEffect).toBe('landed-after-settlement');
      check.close();
    } finally {
      for (const child of children) child.process.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
