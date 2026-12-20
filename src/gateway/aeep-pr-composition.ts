import { createGitHubAeepPrEffect } from '../adapters/vcs/github-aeep-pr-effect';
import { readGitHubCredentialAccountId } from '../adapters/vcs/github-aeep-credential';
import { createGitHubAeepRepair } from '../adapters/vcs/github-aeep-pr-repair';
import type { SqliteJobLedger } from '../ledger/job-ledger';
import type { CommandRunner } from '../lib/run-command';
import type { AeepPrObservationAuthority } from './aeep-pr-binding';
import type { AeepPrEffectAuthority } from './aeep-pr-creation';
import { selectAeepPrEntry, type AeepPrAttemptEntry } from './aeep-pr-entry';
import { createAeepPrReconciliationHost } from './aeep-pr-reconciliation-host';
import { wireAeepRepair, type AeepReconcileSource, type AeepReconcileTarget } from './aeep-pr-repair-wiring';

/** One order the host still holds: the full dispatch, its job and the head commit the order approved. The ledger keeps
 * only hashes of these, so the host that holds the orders supplies them. A key with no order is simply not looked at. */
export interface AeepOrderRecord { dispatch: unknown; jobId: string; headSha: string }
export interface AeepOrderSource { find(dispatchKey: string): Promise<AeepOrderRecord | undefined> }

/**
 * The dispatches the observer should look at again: those the ledger shows as `unresolved`. A dispatch still marked
 * `started` is left out on purpose. Its effect may still be running, so a look now could find nothing and wrongly count as
 * a completed read; it is looked at only once its calls have ended. A ledger that cannot be read throws, which the
 * reconciler turns into "nothing looked at", so the repair job flags and closes nothing.
 */
export function createLedgerPendingSource(ledger: Pick<SqliteJobLedger, 'listAeepRepairJobs'>, orders: AeepOrderSource,
  reconcile: AeepReconcileSource['reconcile']): AeepReconcileSource {
  return {
    async pending(): Promise<readonly AeepReconcileTarget[]> {
      const targets: AeepReconcileTarget[] = [];
      for (const job of ledger.listAeepRepairJobs()) {
        if (job.state !== 'unresolved') continue;
        try {
          const order = await orders.find(job.key);
          if (order !== undefined) targets.push({ dispatch: order.dispatch, jobId: order.jobId, headSha: order.headSha });
        } catch { /* this key has no order to look at */ }
      }
      return targets;
    },
    reconcile,
  };
}

/** What the embedding host provides. Production passes none until the real credentials and authority checks exist. */
export interface AeepGatewayHost {
  runner: CommandRunner;
  provider: { repository: string; repositoryId: number; baseBranch: string; trustedDirectory: string; timeoutMs: number; flagGuideUrl: string };
  /** One credential per role. The repair credential must act as the gateway author account. */
  credentials: { effect?: string; observer?: string; repair?: string };
  creationAuthority?: AeepPrEffectAuthority;
  observationAuthority?: AeepPrObservationAuthority;
  orders?: AeepOrderSource;
  /** The account the repair credential acts as. Defaults to a read of the code host. */
  repairAccountId?: () => Promise<number | undefined>;
}

export interface AeepCompositionOptions {
  /** `AEEP_PR_GATEWAY_ENABLED`. */
  enabled: boolean;
  /** `AEEP_GATEWAY_AUTHOR_ID`. Passed once to the observer, the repair policy and the repair adapter. */
  gatewayAuthorId: number | undefined;
  ledger: SqliteJobLedger | undefined;
  host: AeepGatewayHost | undefined;
  tickEveryMs: number;
  nowMs?: () => number;
  logger: { info(fields: Record<string, unknown>, message: string): void; warn(fields: Record<string, unknown>, message: string): void; error(fields: Record<string, unknown>, message: string): void };
}

export type AeepComposition =
  | { status: 'off' }
  | { status: 'failed-closed'; missing: string[] }
  | { status: 'on'; entry: AeepPrAttemptEntry; tick: () => Promise<void>; stop(): void; ready(): Promise<boolean> };

function missingPieces(options: AeepCompositionOptions): string[] {
  const { gatewayAuthorId, ledger, host } = options;
  const missing: string[] = [];
  if (!Number.isSafeInteger(gatewayAuthorId) || (gatewayAuthorId ?? 0) < 1) missing.push('AEEP_GATEWAY_AUTHOR_ID');
  if (ledger === undefined) missing.push('job ledger');
  if (host === undefined) return [...missing, 'host (credentials, authority checks and orders)'];
  if (!host.credentials.effect?.trim()) missing.push('effect credential');
  if (!host.credentials.observer?.trim()) missing.push('observer credential');
  if (!host.credentials.repair?.trim()) missing.push('repair credential');
  if (host.creationAuthority === undefined) missing.push('creation authority check');
  if (host.observationAuthority === undefined) missing.push('observation authority check');
  if (host.orders === undefined) missing.push('order source');
  return missing;
}

/**
 * Composes the AEEP gateway entry and the repair job. Off (the default) returns at once: nothing is built, read or
 * registered. On, a missing piece is logged and nothing is registered. When complete, the start-up check runs first (on
 * the first tick): the repair credential must act as the account `AEEP_GATEWAY_AUTHOR_ID` names, and if not, the repair
 * task is never registered and the entry stays blocked, because a gateway that cannot repair must not create.
 */
export function composeAeepPrGateway(options: AeepCompositionOptions): AeepComposition {
  if (options.enabled !== true) return { status: 'off' };
  const { logger } = options;
  const missing = missingPieces(options);
  if (missing.length > 0) {
    logger.error({ missing, fix: 'set the missing pieces, or set AEEP_PR_GATEWAY_ENABLED=false' }, 'AEEP gateway switch is on but a required piece is missing, so nothing was registered');
    return { status: 'failed-closed', missing };
  }
  const ledger = options.ledger as SqliteJobLedger;
  const host = options.host as AeepGatewayHost;
  const authorId = options.gatewayAuthorId as number;
  const { provider, runner } = host;
  const common = { repository: provider.repository, trustedDirectory: provider.trustedDirectory, timeoutMs: provider.timeoutMs };
  const orders = host.orders as AeepOrderSource;
  const observationAuthority = host.observationAuthority as AeepPrObservationAuthority;
  const observerSettings = { ...common, repositoryId: provider.repositoryId, baseBranch: provider.baseBranch, gatewayAuthorId: authorId, token: host.credentials.observer as string };

  let repair: ReturnType<typeof createGitHubAeepRepair>;
  let rawEntry: AeepPrAttemptEntry;
  try {
    rawEntry = selectAeepPrEntry({ enabled: true, ledger, authority: host.creationAuthority as AeepPrEffectAuthority,
      buildEffect: () => createGitHubAeepPrEffect({ ...common, repositoryId: provider.repositoryId, baseBranch: provider.baseBranch, token: host.credentials.effect as string }, runner) });
    repair = createGitHubAeepRepair({ ...common, gatewayAuthorId: authorId, flagGuideUrl: provider.flagGuideUrl, token: host.credentials.repair as string }, runner);
  } catch (error) {
    logger.error({ reason: error instanceof Error ? error.message : 'unknown' }, 'AEEP gateway pieces are invalid, so nothing was registered');
    return { status: 'failed-closed', missing: ['valid provider settings'] };
  }

  const reconcileSource = createLedgerPendingSource(ledger, orders, (target, signal) => createAeepPrReconciliationHost({
    ledger, authority: observationAuthority, provider: observerSettings, runner, dispatch: target.dispatch, jobId: target.jobId,
    headSha: target.headSha, timeoutMs: provider.timeoutMs }).reconcile(signal));
  const accountId = host.repairAccountId ?? (() => readGitHubCredentialAccountId({ token: host.credentials.repair as string, trustedDirectory: provider.trustedDirectory, timeoutMs: provider.timeoutMs }, runner));

  let started: Promise<ReturnType<typeof wireAeepRepair> | undefined> | undefined;
  const ensure = (): Promise<ReturnType<typeof wireAeepRepair> | undefined> => (started ??= (async () => {
    let found: number | undefined;
    try { found = await accountId(); } catch { found = undefined; }
    if (found !== authorId) {
      logger.error({ expected: authorId, found: found ?? 'unreadable', fix: 'use a repair credential for the gateway bot account, or correct AEEP_GATEWAY_AUTHOR_ID' },
        'AEEP repair job refused to start: the repair credential does not act as the account AEEP_GATEWAY_AUTHOR_ID names');
      return undefined;
    }
    logger.info({ authorId }, 'AEEP repair credential matches the gateway author, so the repair job is registered');
    return wireAeepRepair({ enabled: true, ledger, pullRequests: repair.source, sink: repair.sink, reconcileSource,
      policy: { repository: provider.repository, repositoryId: provider.repositoryId, baseBranch: provider.baseBranch, gatewayAuthorId: authorId },
      nowMs: options.nowMs, tickEveryMs: options.tickEveryMs, logger });
  })());

  const entry: AeepPrAttemptEntry = { async attempt(input, jobId, headSha, signal) {
    // Blocked, with no ledger write and no provider call, until the start-up check has passed.
    return (await ensure()) === undefined ? 'blocked' : rawEntry.attempt(input, jobId, headSha, signal);
  } };
  return { status: 'on', entry, ready: async () => (await ensure()) !== undefined,
    tick: async () => { await (await ensure())?.tick(); },
    stop: () => { void started?.then(job => job?.stop()); } };
}
