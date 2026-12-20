/**
 * Offline decision core of the AEEP detect-and-repair job. It reads a ledger view and a list of open pull requests and
 * returns a plan. It makes no network call, holds no credential and is not mounted in production. The scheduler, the
 * ledger read and every provider call sit behind the interfaces below, and only fakes implement them.
 */

/** How often the repair job runs. The repository owner chose 15 minutes on 20 December 2026; ADR 0139, Decision 3. */
export const AEEP_PR_REPAIR_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How long a started effect may stay unanswered before it counts as `unresolved` (owner choice, ADR 0139, Decision 3).
 * A stray pull request therefore lives for at most this window plus one run of the job: about 25 minutes.
 */
export const AEEP_PR_UNRESOLVED_WINDOW_MS = 10 * 60 * 1000;

/** The most pull requests one run closes. A larger plan is a sign of a bad read, so the rest are flagged for a person. */
export const AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN = 25;

const headPattern = /^aeep\/[a-f0-9]{64}$/;

export type AeepRepairJobState = 'started' | 'bound' | 'unresolved' | 'revoked' | 'cancelled';

/** The ledger's view of one AEEP job key. `sinceMs` is when the effect started (or became unresolved), in epoch ms. */
export interface AeepRepairJobView {
  key: string;
  state: AeepRepairJobState;
  boundPullRequestNumber?: number;
  sinceMs?: number;
}

/** A failed ledger read is its own value, never an empty list: an empty ledger and an unreadable one differ. */
export type AeepRepairLedgerSnapshot = { ok: true; jobs: readonly AeepRepairJobView[] } | { ok: false };

export interface AeepRepairPullRequest {
  number: number;
  state: string;
  draft: boolean;
  headSha: string;
  author: { id: number; type: string; login: string };
  base: { ref: string; repositoryId: number; repository: string };
  head: { ref: string; repositoryId: number; repository: string };
}

export interface AeepRepairPolicy {
  repository: string;
  repositoryId: number;
  baseBranch: string;
  /** Numeric id of the gateway App's bot account. The login is never used: a login can be imitated, an id cannot. */
  gatewayAuthorId: number;
  nowMs: number;
}

export type AeepRepairCloseReason = 'foreign-author' | 'duplicate-of-bound' | 'revoked-or-cancelled' | 'unresolved-after-window';

export type AeepRepairFlagReason =
  | 'not-a-draft' | 'ledger-unavailable' | 'unknown-key' | 'unrecognised-head' | 'outside-pinned-scope'
  | 'bound-but-revoked' | 'bound-number-missing' | 'started-past-window' | 'unresolved-time-unknown'
  | 'ledger-ambiguous' | 'inconsistent-listing' | 'unknown-state' | 'close-cap-exceeded';

export type AeepRepairLeaveReason = 'not-open' | 'not-aeep-head' | 'bound-genuine' | 'in-flight-window' | 'unresolved-within-window';

export type AeepRepairAction =
  | { kind: 'close'; number: number; reason: AeepRepairCloseReason; expectedHeadSha: string; requireDraft: boolean }
  | { kind: 'flag'; number: number; reason: AeepRepairFlagReason }
  | { kind: 'leave'; number: number; reason: AeepRepairLeaveReason };

export interface AeepRepairPlan {
  actions: AeepRepairAction[];
  ledgerAvailable: boolean;
}

/** Same rule as the pull-request observer: the numeric id of the bot account and the type `Bot`. */
function isGateway(pr: AeepRepairPullRequest, gatewayAuthorId: number): boolean {
  return pr.author.id === gatewayAuthorId && pr.author.type === 'Bot';
}

function inPinnedScope(pr: AeepRepairPullRequest, policy: AeepRepairPolicy, key: string | undefined): boolean {
  return pr.base.repositoryId === policy.repositoryId && pr.head.repositoryId === policy.repositoryId &&
    pr.base.repository === policy.repository && pr.head.repository === policy.repository &&
    pr.base.ref === policy.baseBranch && (key === undefined || pr.head.ref === 'aeep/' + key);
}

function indexLedger(jobs: readonly AeepRepairJobView[]): Map<string, AeepRepairJobView | 'ambiguous'> {
  const byKey = new Map<string, AeepRepairJobView | 'ambiguous'>();
  for (const job of jobs) {
    const seen = byKey.get(job.key);
    if (seen === undefined) byKey.set(job.key, job);
    else if (seen === 'ambiguous' || JSON.stringify(seen) !== JSON.stringify(job)) byKey.set(job.key, 'ambiguous');
  }
  return byKey;
}

/** Plans the repair. Pure: the same input gives the same plan. Unsure means flag, never close. */
export function planAeepPrRepair(ledger: AeepRepairLedgerSnapshot, pullRequests: readonly AeepRepairPullRequest[],
  policy: AeepRepairPolicy): AeepRepairPlan {
  const actions: AeepRepairAction[] = [];
  const index = ledger.ok ? indexLedger(ledger.jobs) : undefined;
  const counts = new Map<number, number>();
  for (const pr of pullRequests) counts.set(pr.number, (counts.get(pr.number) ?? 0) + 1);
  const handled = new Set<number>();

  for (const pr of pullRequests) {
    if (handled.has(pr.number)) continue;
    handled.add(pr.number);
    if ((counts.get(pr.number) ?? 0) > 1) { actions.push({ kind: 'flag', number: pr.number, reason: 'inconsistent-listing' }); continue; }
    if (pr.state !== 'open') { actions.push({ kind: 'leave', number: pr.number, reason: 'not-open' }); continue; }
    if (!pr.head.ref.startsWith('aeep/')) { actions.push({ kind: 'leave', number: pr.number, reason: 'not-aeep-head' }); continue; }

    if (!isGateway(pr, policy.gatewayAuthorId)) {
      // Only the gateway may open `aeep/` heads. Without a readable ledger nothing is closed.
      actions.push(index === undefined
        ? { kind: 'flag', number: pr.number, reason: 'ledger-unavailable' }
        : { kind: 'close', number: pr.number, reason: 'foreign-author', expectedHeadSha: pr.headSha, requireDraft: false });
      continue;
    }
    actions.push(planGatewayPullRequest(pr, index, policy));
  }

  return capCloses({ actions, ledgerAvailable: ledger.ok });
}

function planGatewayPullRequest(pr: AeepRepairPullRequest, index: ReturnType<typeof indexLedger> | undefined,
  policy: AeepRepairPolicy): AeepRepairAction {
  const flag = (reason: AeepRepairFlagReason): AeepRepairAction => ({ kind: 'flag', number: pr.number, reason });
  const close = (reason: AeepRepairCloseReason): AeepRepairAction =>
    ({ kind: 'close', number: pr.number, reason, expectedHeadSha: pr.headSha, requireDraft: true });
  if (index === undefined) return flag('ledger-unavailable');
  if (!headPattern.test(pr.head.ref)) return flag('unrecognised-head');
  const key = pr.head.ref.slice('aeep/'.length);
  if (!inPinnedScope(pr, policy, key)) return flag('outside-pinned-scope');
  // A person may have marked a genuine pull request ready, so a pull request that is not a draft is never closed.
  if (!pr.draft) return flag('not-a-draft');
  const job = index.get(key);
  if (job === undefined) return flag('unknown-key');
  if (job === 'ambiguous') return flag('ledger-ambiguous');

  if (job.state === 'bound') {
    const bound = job.boundPullRequestNumber;
    if (!Number.isSafeInteger(bound) || (bound as number) < 1) return flag('bound-number-missing');
    return pr.number === bound ? { kind: 'leave', number: pr.number, reason: 'bound-genuine' } : close('duplicate-of-bound');
  }
  // A bound pull request is never closed, even when its key was later revoked: a person decides.
  if (job.boundPullRequestNumber === pr.number) return flag('bound-but-revoked');
  switch (job.state) {
    case 'revoked':
    case 'cancelled':
      return close('revoked-or-cancelled');
    case 'started': {
      const age = windowAge(job, policy.nowMs);
      if (age === undefined) return flag('unresolved-time-unknown');
      return age < AEEP_PR_UNRESOLVED_WINDOW_MS ? { kind: 'leave', number: pr.number, reason: 'in-flight-window' } : flag('started-past-window');
    }
    case 'unresolved': {
      const age = windowAge(job, policy.nowMs);
      if (age === undefined) return flag('unresolved-time-unknown');
      return age < AEEP_PR_UNRESOLVED_WINDOW_MS ? { kind: 'leave', number: pr.number, reason: 'unresolved-within-window' } : close('unresolved-after-window');
    }
    default:
      return flag('unknown-state');
  }
}

/** Milliseconds since the effect started, or undefined when the ledger gave no usable time (including one in the future). */
function windowAge(job: AeepRepairJobView, nowMs: number): number | undefined {
  const since = job.sinceMs;
  if (typeof since !== 'number' || !Number.isFinite(since) || !Number.isFinite(nowMs) || since > nowMs) return undefined;
  return nowMs - since;
}

function capCloses(plan: AeepRepairPlan): AeepRepairPlan {
  let closes = 0;
  const actions = plan.actions.map((a): AeepRepairAction => {
    if (a.kind !== 'close') return a;
    closes += 1;
    return closes > AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN ? { kind: 'flag', number: a.number, reason: 'close-cap-exceeded' } : a;
  });
  return { ...plan, actions };
}

/** Reads the ledger. A throw or `{ ok: false }` both mean the ledger is unavailable. */
export interface AeepRepairLedgerReader { read(): Promise<AeepRepairLedgerSnapshot> }

/** Lists the open pull requests on `aeep/` heads in the pinned repository. */
export interface AeepRepairPullRequestSource { listOpenAeepPullRequests(): Promise<readonly AeepRepairPullRequest[]> }

export interface AeepRepairCloseRequest {
  number: number;
  reason: AeepRepairCloseReason;
  expectedHeadSha: string;
  /** When true the sink must refuse to close a pull request that is no longer a draft. */
  requireDraft: boolean;
}

/** The sink re-reads the pull request and refuses when it changed since listing (head moved, marked ready, closed). */
export interface AeepRepairSink {
  close(request: AeepRepairCloseRequest): Promise<'closed' | 'skipped-changed'>;
  /** Idempotent per (number, reason): the job runs every 15 minutes and must not repeat a notice. */
  flag(number: number, reason: AeepRepairFlagReason): Promise<void>;
}

export interface AeepRepairJobDeps {
  ledger: AeepRepairLedgerReader;
  pullRequests: AeepRepairPullRequestSource;
  sink: AeepRepairSink;
  policy: Omit<AeepRepairPolicy, 'nowMs'>;
  nowMs: () => number;
}

export interface AeepRepairRunResult {
  outcome: 'completed' | 'listing-failed';
  plan: AeepRepairPlan;
  closed: number[];
  skipped: number[];
  flagged: number[];
  failed: number[];
}

export async function runAeepPrRepair(deps: AeepRepairJobDeps): Promise<AeepRepairRunResult> {
  const empty = (outcome: AeepRepairRunResult['outcome']): AeepRepairRunResult =>
    ({ outcome, plan: { actions: [], ledgerAvailable: false }, closed: [], skipped: [], flagged: [], failed: [] });
  let pullRequests: readonly AeepRepairPullRequest[];
  try { pullRequests = await deps.pullRequests.listOpenAeepPullRequests(); } catch { return empty('listing-failed'); }
  let ledger: AeepRepairLedgerSnapshot;
  try { ledger = await deps.ledger.read(); } catch { ledger = { ok: false }; }
  const plan = planAeepPrRepair(ledger, pullRequests, { ...deps.policy, nowMs: deps.nowMs() });
  const result: AeepRepairRunResult = { outcome: 'completed', plan, closed: [], skipped: [], flagged: [], failed: [] };
  for (const action of plan.actions) {
    if (action.kind === 'leave') continue;
    try {
      if (action.kind === 'flag') { await deps.sink.flag(action.number, action.reason); result.flagged.push(action.number); continue; }
      const outcome = await deps.sink.close({ number: action.number, reason: action.reason,
        expectedHeadSha: action.expectedHeadSha, requireDraft: action.requireDraft });
      (outcome === 'closed' ? result.closed : result.skipped).push(action.number);
    } catch { result.failed.push(action.number); }
  }
  return result;
}

/** Starts and stops a repeating task. The only scheduler in this slice is a fake. */
export interface AeepRepairScheduler { every(intervalMs: number, task: () => Promise<void>): { stop(): void } }

/** Registers the job at the named interval. A run that is still going when the next tick fires makes that tick a no-op. */
export function startAeepPrRepairJob(scheduler: AeepRepairScheduler, deps: AeepRepairJobDeps,
  onResult: (result: AeepRepairRunResult) => void = () => undefined): { stop(): void } {
  let running = false;
  return scheduler.every(AEEP_PR_REPAIR_INTERVAL_MS, async () => {
    if (running) return;
    running = true;
    try { onResult(await runAeepPrRepair(deps)); } catch { /* a failed run is retried at the next tick */ } finally { running = false; }
  });
}
