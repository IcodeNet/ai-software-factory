import { createGitHubAeepPrObserver, type GitHubAeepObserverSettings } from '../adapters/vcs/github-aeep-pr-observer';
import type { SqliteJobLedger } from '../ledger/job-ledger';
import type { CommandRunner } from '../lib/run-command';
import { AeepPrBinding, type AeepPrObservationAuthority } from './aeep-pr-binding';
import { parseAeepDispatch } from './aeep-receipt';

export interface AeepPrReconciliationHostOptions {
  ledger: Pick<SqliteJobLedger, 'lookupAeepDispatch' | 'bindAeepPullRequest'>;
  authority: AeepPrObservationAuthority;
  provider: GitHubAeepObserverSettings;
  runner: CommandRunner;
  dispatch: unknown;
  jobId: string;
  headSha: string;
  timeoutMs: number;
}

/** One independently approved immutable reconciliation plan. The embedding host supplies
 * authenticated current read authority and the pinned provider identity; no worker effect port. */
export function createAeepPrReconciliationHost(options: AeepPrReconciliationHostOptions) {
  const dispatch = parseAeepDispatch(options.dispatch);
  const { jobId, headSha, timeoutMs } = options;
  if (dispatch.order.repository !== options.provider.repository || typeof jobId !== 'string' ||
      !jobId.trim() || jobId.length > 256 || typeof headSha !== 'string' ||
      !/^[a-f0-9]{40}$/.test(headSha) || headSha === dispatch.order.baseSha ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
    throw new Error('Invalid PR reconciliation host plan');
  const observer = createGitHubAeepPrObserver(options.provider, options.runner);
  const binding = new AeepPrBinding(options.ledger, options.authority, observer);
  let pending = false;
  return {
    /** A timeout returns unreadable (the look did not finish) and does not permit a second underlying observation until settlement. */
    async reconcile(signal?: AbortSignal): ReturnType<AeepPrBinding['reconcile']> {
      if (pending || signal?.aborted) return 'unreadable';
      pending = true;
      const timeout = AbortSignal.timeout(timeoutMs);
      const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let onAbort: () => void = () => undefined;
      const cancelled = new Promise<'unreadable'>(resolve => {
        onAbort = () => resolve('unreadable');
        deadline.addEventListener('abort', onAbort, { once: true });
        if (deadline.aborted) onAbort();
      });
      const operation = binding.reconcile(dispatch, jobId, headSha, deadline).finally(() => { pending = false; });
      try { return await Promise.race([operation, cancelled]); }
      finally { deadline.removeEventListener('abort', onAbort); }
    },
  };
}
