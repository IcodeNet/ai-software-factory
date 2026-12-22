import { describe, expect, it, vi } from 'vitest';
import { createGitHubAeepPrEffect } from '../adapters/vcs/github-aeep-pr-effect';
import { SqliteJobLedger } from '../ledger/job-ledger';
import { BASE_SHA, HEAD_SHA, REPO, makeDispatch, makeFakeHost } from './__mocks__/makeMockAeepWiring.mock';
import { AeepPrBinding } from './aeep-pr-binding';
import { selectAeepPrEntry } from './aeep-pr-entry';
import { AeepReceiptReceiver } from './aeep-receipt';

const settings = { repository: REPO, repositoryId: 123, baseBranch: 'main', trustedDirectory: '/trusted', token: 'fixture-only', timeoutMs: 1000 };

function setup(enabled: boolean) {
  const dispatch = makeDispatch();
  const ledger = new SqliteJobLedger(':memory:', { newId: () => 'job-1' });
  ledger.reserveAeepDispatch({ taskId: 'wire-task', fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const start = vi.spyOn(ledger, 'startAeepPrEffect');
  const host = makeFakeHost();
  const authority = { permitsCreation: vi.fn(async () => true) };
  const buildEffect = vi.fn(() => createGitHubAeepPrEffect(settings, host.runner));
  const entry = selectAeepPrEntry({ enabled, ledger, authority, buildEffect });
  return { dispatch, ledger, host, entry, buildEffect, authority, start };
}

describe('AEEP pull-request entry selection', () => {
  it.each(['true', 1, 'on', 'yes', {}, undefined, null])('should stay blocked and build no effect when the switch is %j and not the boolean true', async (value) => {
    const { dispatch, ledger, host, authority, buildEffect } = setup(false);
    const entry = selectAeepPrEntry({ enabled: value as unknown as boolean, ledger, authority, buildEffect });
    expect(await entry.attempt(dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    expect(buildEffect).not.toHaveBeenCalled();
    expect(host.runner).not.toHaveBeenCalled();
    ledger.close();
  });

  it('should stay blocked, build no effect and call no provider when the switch is off', async () => {
    const { dispatch, ledger, host, entry, buildEffect } = setup(false);
    expect(await entry.attempt(dispatch, 'job-1', HEAD_SHA)).toBe('blocked');
    expect(buildEffect).not.toHaveBeenCalled();
    expect(host.runner).not.toHaveBeenCalled();
    expect(ledger.listAeepRepairJobs()).toEqual([]);
    ledger.close();
  });

  it('should open the draft once through the gateway when the switch is on and refuse a second attempt', async () => {
    const { dispatch, ledger, host, entry } = setup(true);
    expect(await entry.attempt(dispatch, 'job-1', HEAD_SHA)).toBe('unresolved');
    expect(host.state.pull).toMatchObject({ draft: true });
    const posts = () => host.calls.filter(c => c.method === 'POST').length;
    expect(posts()).toBe(2);
    expect(await entry.attempt(dispatch, 'job-1', HEAD_SHA)).toBe('unresolved');
    expect(posts()).toBe(2);
    expect(ledger.readAeepEffect(dispatch.key)).toMatchObject({ fence: 1, endReason: 'completed' });
    ledger.close();
  });

  it('should write the one-shot marker only through startAeepPrEffect', async () => {
    const { dispatch, ledger, entry, start } = setup(true);
    await entry.attempt(dispatch, 'job-1', HEAD_SHA);
    expect(start).toHaveBeenCalledTimes(1);
    ledger.close();
  });

  it('should show the pull request number on the job once the observer binds it', async () => {
    const { dispatch, ledger, entry } = setup(true);
    await entry.attempt(dispatch, 'job-1', HEAD_SHA);
    expect(ledger.statusAeepDispatch('job-1')?.pullRequestNumber).toBeUndefined();
    const observer = { observe: async () => ({ repository: REPO, headRepository: REPO, headRef: 'refs/heads/aeep/' + dispatch.key,
      baseSha: BASE_SHA, headSha: HEAD_SHA, number: 12 }) };
    const binding = new AeepPrBinding(ledger, { permitsRead: async () => true }, observer);
    expect(await binding.reconcile(dispatch, 'job-1', HEAD_SHA)).toBe('bound');
    expect(ledger.statusAeepDispatch('job-1')?.pullRequestNumber).toBe(12);
    expect(ledger.lookupAeepDispatch(dispatch.key)?.pullRequestNumber).toBe(12);
    expect(await binding.reconcile(dispatch, 'job-1', HEAD_SHA)).toBe('existing');
    const receiver = new AeepReceiptReceiver(ledger, { permitsReservation: async () => true, permitsRead: async () => true });
    expect(await receiver.read({}, 'status', 'job-1')).toMatchObject({ kind: 'observed', receipt: { pullRequestNumber: 12 } });
    expect(ledger.listAeepRepairJobs()).toEqual([expect.objectContaining({ key: dispatch.key, state: 'bound', boundPullRequestNumber: 12 })]);
    ledger.close();
  });

  it('should keep sinceMs as the original start time when a key moves from started to unresolved', async () => {
    const { dispatch, ledger } = setup(true);
    const intent = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', repository: REPO, baseSha: BASE_SHA, headSha: HEAD_SHA };
    expect(ledger.startAeepPrEffect(intent, 'wire-task', 1, 1_000)).toBe('started');
    expect(ledger.listAeepRepairJobs()).toEqual([{ key: dispatch.key, state: 'started', sinceMs: 1_000 }]);
    ledger.endAeepPrEffect(dispatch.key, 600_000, 'deadline');
    expect(ledger.listAeepRepairJobs()).toEqual([{ key: dispatch.key, state: 'unresolved', sinceMs: 1_000 }]);
    ledger.revokeAeepFence('wire-task', 1, 'n-1', 700_000);
    expect(ledger.listAeepRepairJobs()).toEqual([{ key: dispatch.key, state: 'revoked', sinceMs: 1_000 }]);
    ledger.close();
  });

  it('should mark a key whose close claim is unconfirmed or closing, and no other claim state', async () => {
    const { dispatch, ledger } = setup(true);
    const intent = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: 'job-1', repository: REPO, baseSha: BASE_SHA, headSha: HEAD_SHA };
    ledger.startAeepPrEffect(intent, 'wire-task', 1, 1_000);
    ledger.endAeepPrEffect(dispatch.key, 600_000, 'deadline');
    const db = (ledger as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db;
    const state = (pr: number, claim: string) => {
      db.prepare('DELETE FROM aeep_close_claim').run();
      db.prepare('INSERT INTO aeep_close_claim (dispatch_key, pull_request_number, generation, state, claimed_at_ms, settled_at_ms) VALUES (?, ?, 1, ?, 10, NULL)').run(dispatch.key, pr, claim);
      return ledger.listAeepRepairJobs()[0]?.closeClaimOpen;
    };
    expect(state(3, 'unconfirmed')).toBe(true);
    expect(state(3, 'closing')).toBe(true);
    for (const settled of ['held', 'completed', 'released', 'voided']) expect(state(3, settled)).toBeUndefined();
    ledger.close();
  });
});
