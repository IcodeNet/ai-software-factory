import { createHash } from 'node:crypto';
import type { GatewayClock } from '../aeep-pr-gateway';
import { parseAeepDispatch } from '../aeep-receipt';

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** An invented dispatch for one task and lease generation (the fence), keyed the way the ledger expects. */
export function makeDispatch(taskId: string, fence: number) {
  const order = { schemaVersion: 1, taskId, repository: 'example/widgets', baseSha: 'a'.repeat(40), workflow: 'ticket-to-pr',
    item: { id: 'W-1', title: 'Title', description: 'Description', acceptanceCriteria: 'Criteria' } };
  return parseAeepDispatch({ key: sha(JSON.stringify(['aeep-dispatch-v1', taskId, fence])), payloadSha256: sha(JSON.stringify(order)),
    order, lease: { taskId, workerId: 'worker-1', fence } });
}

/** A clock that moves only when a test calls `advance`, firing any timer that falls due. */
export class FakeClock implements GatewayClock {
  t = 1_000_000;
  private timers: Array<{ at: number; fire: () => void }> = [];
  nowMs() { return this.t; }
  after(ms: number, fire: () => void) {
    const entry = { at: this.t + ms, fire };
    this.timers.push(entry);
    return () => { this.timers = this.timers.filter((x) => x !== entry); };
  }
  get pendingTimers() { return this.timers.length; }
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t);
    this.timers = this.timers.filter((x) => x.at > this.t);
    due.forEach((x) => x.fire());
  }
}
