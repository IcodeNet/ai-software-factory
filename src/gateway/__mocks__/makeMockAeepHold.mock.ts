import { SqliteJobLedger, type AeepEffectEndReason } from '../../ledger/job-ledger';
import { makeDispatch } from './makeMockAeepGateway.mock';

export const HOLD_TASK = 'hold-task';
export const HOLD_JOB = 'job-1';
export const HOLD_HEAD = 'c'.repeat(40);
/** When the invented attempt started, and when its calls ended (one minute later). */
export const HOLD_START_MS = 1_000_000;
export const HOLD_END_MS = HOLD_START_MS + 60_000;

/**
 * A ledger holding one reassignment hold: a dispatch for generation 1 whose attempt recorded "started", whose calls
 * ended (`end`, or left open with `'open'`), and whose fence was then revoked, so the acknowledgement said an effect may
 * be in flight. `revoke: false` leaves the fence as it is.
 */
export function makeHeldLedger(opts: { file?: string; end?: AeepEffectEndReason | 'open'; revoke?: boolean; start?: boolean } = {}) {
  const dispatch = makeDispatch(HOLD_TASK, 1);
  const ledger = new SqliteJobLedger(opts.file ?? ':memory:', { newId: () => HOLD_JOB });
  ledger.reserveAeepDispatch({ taskId: HOLD_TASK, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
  const intent = { dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId: HOLD_JOB, repository: dispatch.order.repository,
    baseSha: dispatch.order.baseSha, headSha: HOLD_HEAD };
  if (opts.start !== false) {
    ledger.startAeepPrEffect(intent, HOLD_TASK, 1, HOLD_START_MS);
    if (opts.end !== 'open') ledger.endAeepPrEffect(dispatch.key, HOLD_END_MS, opts.end ?? 'revoked');
  }
  const ack = opts.revoke === false ? undefined : ledger.revokeAeepFence(HOLD_TASK, 1, 'nonce-1', HOLD_END_MS);
  return { dispatch, ledger, intent, ack };
}

/**
 * A ledger holding `count` reassignment holds, one per invented task `hold-task-1` to `hold-task-<count>`, with jobs
 * `job-1` to `job-<count>`. Task i started i milliseconds after `HOLD_START_MS`, so task 1 is the oldest; every one ended
 * at `HOLD_END_MS` (`revoked`) and was then revoked. Returns the dispatch keys in the same order.
 */
export function makeManyHeldLedger(count: number) {
  let id = 0;
  const ledger = new SqliteJobLedger(':memory:', { newId: () => `job-${++id}` });
  const keys = Array.from({ length: count }, (_, index) => {
    const task = `hold-task-${index + 1}`;
    const dispatch = makeDispatch(task, 1);
    const receipt = ledger.reserveAeepDispatch({ taskId: task, fence: 1, key: dispatch.key, payloadSha256: dispatch.payloadSha256 });
    const jobId = receipt.kind === 'conflict' ? '' : receipt.receipt.jobId;
    ledger.startAeepPrEffect({ dispatchKey: dispatch.key, payloadSha256: dispatch.payloadSha256, jobId, repository: dispatch.order.repository,
      baseSha: dispatch.order.baseSha, headSha: HOLD_HEAD }, task, 1, HOLD_START_MS + index + 1);
    ledger.endAeepPrEffect(dispatch.key, HOLD_END_MS, 'revoked');
    ledger.revokeAeepFence(task, 1, `nonce-${index + 1}`, HOLD_END_MS);
    return dispatch.key;
  });
  return { ledger, keys };
}
