import type express from 'express';
import { createGitHubAeepPrEffect } from '../adapters/vcs/github-aeep-pr-effect';
import { readGitHubCredentialAccountId } from '../adapters/vcs/github-aeep-credential';
import { createGitHubAeepSettlementObserver } from '../adapters/vcs/github-aeep-pr-observer';
import { createGitHubAeepRepair } from '../adapters/vcs/github-aeep-pr-repair';
import type { SqliteJobLedger } from '../ledger/job-ledger';
import type { CommandRunner } from '../lib/run-command';
import { AeepGrantIntakeCore, type AeepGrantAuthenticator } from './aeep-grant-intake';
import { AEEP_INBOUND_TIMEOUT_MS, createAeepInboundRouter, machineSenderCheck } from './aeep-inbound-http';
import type { AeepPrObservationAuthority } from './aeep-pr-binding';
import type { AeepPrEffectAuthority } from './aeep-pr-creation';
import { selectAeepPrEntry, type AeepPrAttemptEntry } from './aeep-pr-entry';
import { AeepRevocationCore, systemGatewayClock, type AeepRevocationAuthenticator } from './aeep-pr-gateway';
import { createAeepPrReconciliationHost } from './aeep-pr-reconciliation-host';
import { wireAeepRepair, type AeepReconcileSource, type AeepReconcileTarget } from './aeep-pr-repair-wiring';
import type { AeepSettlementObserver } from './aeep-settlement';
import type { ControllerIdentityVerifier } from './aeep-trusted-authority';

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

/** How many times the start-up check reads the repair credential's account before it gives up. */
export const AEEP_STARTUP_CHECK_ATTEMPTS = 3;

/** How long to wait after the first and then each later failed read, in milliseconds (5 and 30 seconds). Design defaults in
 * code, not owner decisions. The last value repeats if more attempts are asked for. */
export const AEEP_STARTUP_CHECK_BACKOFF_MS: readonly number[] = [5_000, 30_000];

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
  /** The checks for the inbound revocation and grant route: the machine identity verifier for AEEP's transport
   * credential, the one sender identity it must name, and the signature check for each message kind (`Ed25519RevocationAuthenticator` and
   * `Ed25519GrantAuthenticator`, built from AEEP's one public key). The real machine identity verifier is owed.
   * The deadline, body receive limit and limit on requests at once default to the route's design defaults. */
  inbound?: { sender: ControllerIdentityVerifier; senderSubject: string; grants: AeepGrantAuthenticator; revocations: AeepRevocationAuthenticator;
    timeoutMs?: number; receiveTimeoutMs?: number; maxInFlight?: number };
}

export interface AeepCompositionOptions {
  /** `AEEP_PR_GATEWAY_ENABLED`. */
  enabled: boolean;
  /** `AEEP_GATEWAY_AUTHOR_ID`. Passed once to the observer, the repair policy and the repair adapter. */
  gatewayAuthorId: number | undefined;
  ledger: SqliteJobLedger | undefined;
  host: AeepGatewayHost | undefined;
  tickEveryMs: number;
  /** The one clock. The gateway effect stamps its start and end times with it and the repair job reads it for the 10-minute window and the claim lease. Defaults to `Date.now`. */
  nowMs?: () => number;
  /** The start-up check retries an unreadable account only. Tests inject `sleep`; production uses the defaults. */
  startupRetry?: { attempts?: number; delaysMs?: readonly number[]; sleep?: (ms: number) => Promise<void> };
  logger: { info(fields: Record<string, unknown>, message: string): void; warn(fields: Record<string, unknown>, message: string): void; error(fields: Record<string, unknown>, message: string): void };
}

export type AeepComposition =
  | { status: 'off' }
  | { status: 'failed-closed'; missing: string[] }
  | { status: 'on'; entry: AeepPrAttemptEntry; inbound: express.Router; tick: () => Promise<void>; stop(): void; ready(): Promise<boolean> };

/** The routes the gateway mounts: the inbound revocation and grant route when the composition is on, and none otherwise. */
export function aeepInboundRouters(composition: AeepComposition): express.Router[] {
  return composition.status === 'on' ? [composition.inbound] : [];
}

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
  const inbound = host.inbound;
  if (inbound?.sender === undefined || !inbound.senderSubject?.trim()) missing.push('inbound sender check (revocation and grant routes)');
  if (inbound?.grants === undefined) missing.push('inbound grant signature check');
  if (inbound?.revocations === undefined) missing.push('inbound revocation signature check');
  const timeoutMs = inbound?.timeoutMs;
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)) missing.push('valid inbound timeout (1 to 30,000 milliseconds)');
  const receiveTimeoutMs = inbound?.receiveTimeoutMs;
  if (receiveTimeoutMs !== undefined && (!Number.isSafeInteger(receiveTimeoutMs) || receiveTimeoutMs < 1 || receiveTimeoutMs > (timeoutMs ?? AEEP_INBOUND_TIMEOUT_MS)))
    missing.push('valid inbound receive timeout (1 millisecond up to the inbound timeout)');
  const maxInFlight = inbound?.maxInFlight;
  if (maxInFlight !== undefined && (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 64)) missing.push('valid inbound limit on requests at once (1 to 64)');
  return missing;
}

/**
 * Composes the AEEP gateway entry, the inbound revocation and grant route, and the repair job. Off (the default) returns
 * at once: nothing is built, read, registered or mounted. On, a missing piece is logged and nothing is registered. When complete, the start-up check runs first (on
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

  const nowMs = options.nowMs ?? ((): number => Date.now());
  let repair: ReturnType<typeof createGitHubAeepRepair>;
  let settlementObserver: AeepSettlementObserver;
  let rawEntry: AeepPrAttemptEntry;
  let inbound: express.Router;
  try {
    // Revocations and grants only ever make the gateway refuse more, so the route answers before the start-up check passes.
    const checks = host.inbound as NonNullable<AeepGatewayHost['inbound']>;
    const clock = { nowMs, after: systemGatewayClock.after };
    inbound = createAeepInboundRouter({ revocations: new AeepRevocationCore(ledger, checks.revocations, clock),
      grants: new AeepGrantIntakeCore(ledger, checks.grants, clock), authenticate: machineSenderCheck(checks.sender, checks.senderSubject, nowMs),
      ...(checks.timeoutMs === undefined ? {} : { timeoutMs: checks.timeoutMs }),
      ...(checks.receiveTimeoutMs === undefined ? {} : { receiveTimeoutMs: checks.receiveTimeoutMs }),
      ...(checks.maxInFlight === undefined ? {} : { maxInFlight: checks.maxInFlight }) });
    rawEntry = selectAeepPrEntry({ enabled: true, ledger, clock: { nowMs, after: systemGatewayClock.after }, authority: host.creationAuthority as AeepPrEffectAuthority,
      buildEffect: () => createGitHubAeepPrEffect({ ...common, repositoryId: provider.repositoryId, baseBranch: provider.baseBranch, token: host.credentials.effect as string }, runner) });
    repair = createGitHubAeepRepair({ ...common, repositoryId: provider.repositoryId, gatewayAuthorId: authorId, flagGuideUrl: provider.flagGuideUrl, token: host.credentials.repair as string }, runner);
    settlementObserver = createGitHubAeepSettlementObserver(observerSettings, runner);
  } catch (error) {
    logger.error({ reason: error instanceof Error ? error.message : 'unknown' }, 'AEEP gateway pieces are invalid, so nothing was registered');
    return { status: 'failed-closed', missing: ['valid provider settings'] };
  }

  const reconcileSource = createLedgerPendingSource(ledger, orders, (target, signal) => createAeepPrReconciliationHost({
    ledger, authority: observationAuthority, provider: observerSettings, runner, dispatch: target.dispatch, jobId: target.jobId,
    headSha: target.headSha, timeoutMs: provider.timeoutMs }).reconcile(signal));
  const accountId = host.repairAccountId ?? (() => readGitHubCredentialAccountId({ token: host.credentials.repair as string, trustedDirectory: provider.trustedDirectory, timeoutMs: provider.timeoutMs }, runner));

  // The start-up check. A mismatch is permanent and is never retried. An unreadable account (a failed or thrown read) may be
  // transient, so it is read again up to `attempts` times with a back-off. Until the check passes every answer is "blocked"
  // (failed closed), the retries run in the background and never hold up a caller, and once it has given up the result is
  // kept until the gateway restarts, with a log line that says so.
  const attempts = Math.max(1, Math.floor(options.startupRetry?.attempts ?? AEEP_STARTUP_CHECK_ATTEMPTS));
  const delaysMs = options.startupRetry?.delaysMs ?? AEEP_STARTUP_CHECK_BACKOFF_MS;
  const sleep = options.startupRetry?.sleep ?? ((ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms).unref(); }));
  let job: ReturnType<typeof wireAeepRepair> | undefined;
  let stopped = false;
  let firstAttempt: Promise<void> | undefined;
  let finish: () => void = () => undefined;
  const finished = new Promise<void>(resolve => { finish = resolve; });

  const readAccount = async (): Promise<{ kind: 'match' } | { kind: 'mismatch'; found: number } | { kind: 'unreadable' }> => {
    let found: number | undefined;
    try { found = await accountId(); } catch { return { kind: 'unreadable' }; }
    if (found === undefined) return { kind: 'unreadable' };
    return found === authorId ? { kind: 'match' } : { kind: 'mismatch', found };
  };

  const step = async (attempt: number): Promise<void> => {
    if (stopped) { finish(); return; }
    const read = await readAccount();
    if (stopped) { finish(); return; }
    if (read.kind === 'match') {
      try {
        job = wireAeepRepair({ enabled: true, ledger, pullRequests: repair.source, sink: repair.sink, reconcileSource, branches: repair.branches, settlementObserver,
          approvedHeadSha: async key => (await orders.find(key))?.headSha,
          policy: { repository: provider.repository, repositoryId: provider.repositoryId, baseBranch: provider.baseBranch, gatewayAuthorId: authorId },
          nowMs, tickEveryMs: options.tickEveryMs, logger });
        logger.info({ authorId }, 'AEEP repair credential matches the gateway author, so the repair job is registered');
      } catch (error) {
        logger.error({ reason: error instanceof Error ? error.message : 'unknown' }, 'AEEP repair job could not be registered, so creation and repair stay blocked');
      }
      finish();
      return;
    }
    if (read.kind === 'mismatch') {
      logger.error({ expected: authorId, found: read.found, fix: 'use a repair credential for the gateway bot account, or correct AEEP_GATEWAY_AUTHOR_ID, then restart the gateway' },
        'AEEP repair job refused to start: the repair credential does not act as the account AEEP_GATEWAY_AUTHOR_ID names');
      finish();
      return;
    }
    if (attempt >= attempts) {
      logger.error({ expected: authorId, found: 'unreadable', attempts, fix: 'restart the gateway once the code host is reachable, or replace the repair credential if it has expired; the check is not tried again until then' },
        `AEEP repair job refused to start: the repair credential's account could not be read after ${attempts} attempts, so creation and repair stay blocked until the gateway is restarted`);
      finish();
      return;
    }
    const retryInMs = delaysMs[Math.min(attempt, delaysMs.length) - 1] ?? 0;
    logger.warn({ attempt, of: attempts, retryInMs }, 'AEEP repair credential check could not read the account, so creation and repair stay blocked while it is tried again');
    void sleep(retryInMs).then(() => step(attempt + 1)).catch(() => {
      logger.error({}, 'AEEP repair credential check stopped unexpectedly, so creation and repair stay blocked until the gateway is restarted');
      finish();
    });
  };

  const ensure = async (): Promise<ReturnType<typeof wireAeepRepair> | undefined> => { await (firstAttempt ??= step(1)); return job; };

  const entry: AeepPrAttemptEntry = { async attempt(input, jobId, headSha, signal) {
    // Blocked, with no ledger write and no provider call, until the start-up check has passed.
    return (await ensure()) === undefined ? 'blocked' : rawEntry.attempt(input, jobId, headSha, signal);
  } };
  return { status: 'on', entry, inbound, ready: async () => { await ensure(); await finished; return job !== undefined; },
    tick: async () => { await (await ensure())?.tick(); },
    stop: () => { stopped = true; job?.stop(); } };
}
