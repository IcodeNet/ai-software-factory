import type { BranchDeleteOutcome, BranchPushRecord, RemoteBranch, RemoteBranchPort } from '../ports/vcs';

/**
 * Offline decision core of the AEEP detect-and-repair job. It reads a ledger view and a list of open pull requests and
 * returns a plan. It makes no network call and holds no credential. The scheduler, the ledger read and every provider
 * call sit behind the interfaces below. The ledger read, the tick, the GitHub listing, close and flag are built in
 * `aeep-pr-repair-wiring.ts` and `src/adapters/vcs/github-aeep-pr-repair.ts`. The composition (`aeep-pr-composition.ts`) starts
 * them on the shared tick, only when `AEEP_PR_GATEWAY_ENABLED` is on, which it is not by default.
 */

/** How often the repair job runs. The repository owner chose 15 minutes on 20 December 2026; ADR 0139, Decision 3. */
export const AEEP_PR_REPAIR_INTERVAL_MS = 15 * 60 * 1000;

/**
 * How long a started effect may stay unanswered before it counts as `unresolved` (owner choice, ADR 0139, Decision 3).
 * A stray pull request therefore lives for at most this window plus one run of the job: about 25 minutes. That holds
 * while one run can close every eligible stray; beyond `AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN` the bound grows by one
 * interval per extra batch.
 */
export const AEEP_PR_UNRESOLVED_WINDOW_MS = 10 * 60 * 1000;

/**
 * The most actions that change the code host in one run: pull request closes and stray branch deletes together. A larger
 * plan is a sign of a bad read, so the rest are flagged for a person. Closes are planned first, and a branch delete uses
 * what is left of the limit.
 */
export const AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN = 25;

/**
 * How old a key must be before a branch `aeep/<key>` with no open pull request counts as a stray: the in-flight window
 * plus one run of the job (25 minutes), the same bound as a stray pull request. A design default, not an owner decision.
 */
export const AEEP_STRAY_BRANCH_WINDOW_MS = AEEP_PR_UNRESOLVED_WINDOW_MS + AEEP_PR_REPAIR_INTERVAL_MS;

/** The most branches one run looks up push records for. The lookups are one request each, so they are bounded like the deletes. */
export const AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN = 25;

/** The most rows one run deletes for each kind of old record (spent revocation nonces, settled close claims). The rest wait for the next run. */
export const AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN = 500;

/**
 * How long a close claim in a final state (`completed`, `released` or `voided`) is kept after it settled: 7 days. A design
 * default, not an owner decision. A claim never outlives the run timeout (10 minutes), so this is far longer than needed.
 */
export const AEEP_CLOSE_CLAIM_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The head ref of a gateway pull request: lower-case `aeep/` and a 64-character lower-case hex key, nothing else. */
const headPattern = /^aeep\/[a-f0-9]{64}$/;

/** A full commit id: 40 hex characters (SHA-1) or 64 (SHA-256). Anything else, including empty, is never closed on. */
const commitIdPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

/**
 * The longest one run of the job may take. It is shorter than the interval, so a run that never settles (a hung ledger
 * read or provider call) is abandoned before the next tick and cannot block every later tick for good.
 */
export const AEEP_PR_REPAIR_RUN_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The ledger states, in plain English:
 * - `started`: the gateway has asked GitHub to open a pull request and has not yet seen the answer.
 * - `unresolved`: the answer was lost; the job waits for the read-only observer to find and bind the one pull request.
 * - `bound`: the observer matched the key to exactly one genuine pull request, and `boundPullRequestNumber` names it.
 * - `revoked` / `cancelled`: the key was withdrawn, so any pull request on its head is a stray.
 */
export type AeepRepairJobState = 'started' | 'bound' | 'unresolved' | 'revoked' | 'cancelled';

/**
 * The ledger's view of one AEEP job key. `sinceMs` is the ORIGINAL time the effect started, in epoch milliseconds, and
 * the ledger keeps it unchanged when the key turns `unresolved` (it is never the time of that transition). It must
 * be measured on the same clock as the policy's `nowMs`, and be a positive finite number.
 */
export interface AeepRepairJobView {
  key: string;
  state: AeepRepairJobState;
  boundPullRequestNumber?: number;
  sinceMs?: number;
  /** True when a close claim for this key is `unconfirmed` or `closing`: a pull request on this key may have been closed by the job and may need reopening, so its branch is kept. */
  closeClaimOpen?: true;
}

/** A failed ledger read is its own value, never an empty list: an empty ledger and an unreadable one differ. */
export type AeepRepairLedgerSnapshot = { ok: true; jobs: readonly AeepRepairJobView[] } | { ok: false };

export interface AeepRepairPullRequest {
  /** True when the listing could not read this entry in full (the other fields are then placeholders). It is flagged, never acted on. */
  malformed?: true;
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
  /** The current time on the same clock as the ledger's `sinceMs`. */
  nowMs: number;
  /**
   * The ledger keys the read-only observer looked at in this run, each with a completed read, so a lost acknowledgement
   * has had its chance to bind. An `unresolved` key past the window is closed only when it is in this set; any other key
   * is flagged. The check is per key, so it holds even when a key crosses the window, or turns `unresolved`, after the
   * observer ran. Absent means no key was looked at.
   */
  reconciledKeys?: ReadonlySet<string>;
  /**
   * True when the reconcile step of this run returned an answer (a set, even an empty one) and did not throw. A stray
   * branch is removed only then, because the observer could otherwise still bind a pull request to its key.
   */
  reconcileSucceeded?: boolean;
}

export type AeepRepairCloseReason = 'foreign-author' | 'duplicate-of-bound' | 'revoked-or-cancelled' | 'unresolved-after-window';

export type AeepRepairFlagReason =
  | 'not-a-draft' | 'ledger-unavailable' | 'unknown-key' | 'unrecognised-head' | 'outside-pinned-scope'
  | 'bound-but-revoked' | 'bound-number-missing' | 'started-past-window' | 'unresolved-time-unknown'
  | 'ledger-ambiguous' | 'inconsistent-listing' | 'unknown-state' | 'close-cap-exceeded'
  | 'bound-elsewhere' | 'invalid-head-sha' | 'malformed-pull-request' | 'reconcile-not-confirmed'
  | 'foreign-author-key-active' | 'reopen-failed' | 'close-unconfirmed';

/** What each flag means, in plain English. The sink writes this into the comment so a reader needs no code table. */
export const AEEP_REPAIR_FLAG_MEANINGS: Readonly<Record<AeepRepairFlagReason, string>> = {
  'not-a-draft': 'Someone marked this pull request ready for review, so the job will not close it. Check whether it is the genuine one and close it by hand if it is not.',
  'ledger-unavailable': 'The job could not read its record of requests, so it closed nothing. Check the gateway ledger.',
  'unknown-key': 'The branch name is not in the gateway record of requests. Check where this pull request came from.',
  'unrecognised-head': 'The branch name does not have the shape the gateway writes. Check where this pull request came from.',
  'outside-pinned-scope': 'The pull request is not on the repository or base branch the gateway is set up for. Check the settings and the pull request.',
  'bound-but-revoked': 'The gateway record says this is the genuine pull request, yet its request was withdrawn. A person decides; nothing was closed.',
  'bound-number-missing': 'The gateway record says the request is bound but holds no pull request number. Check the ledger.',
  'started-past-window': 'The gateway began opening this pull request more than 10 minutes ago and never recorded an answer. Look at the gateway log, then close or bind it by hand.',
  'unresolved-time-unknown': 'The record has no usable start time, so the job cannot tell how old the request is. Check the ledger.',
  'ledger-ambiguous': 'The gateway record holds conflicting entries for this branch. Compare them and decide by hand.',
  'inconsistent-listing': 'The code host listed this pull request more than once, so the job does not trust the listing. Nothing was closed.',
  'unknown-state': 'The gateway record holds a state the job does not know. Check the ledger.',
  'close-cap-exceeded': 'The job planned more closes than its safety limit in one run, which is probably a bad read. Nothing more was closed; the next run continues.',
  'bound-elsewhere': 'The gateway record says this is a real pull request, so the job will not close it. Check the ledger and the bot account setting.',
  'invalid-head-sha': 'The head commit id is not a full commit id, so the job will not close it. Check the pull request.',
  'malformed-pull-request': 'The code host sent this pull request in a shape the job could not read, so it was left alone. Look at it by hand.',
  'reconcile-not-confirmed': 'The read-only check that matches lost answers to pull requests did not complete a read for this pull request\'s branch, so the job left it open. The next run closes it if the check then completes and it is still a stray.',
  'foreign-author-key-active': 'Another author opened this pull request on a branch the gateway still treats as live. First check the gateway bot account setting. If it is right, this is a stray: close it by hand or withdraw the request so the next run closes it.',
  'reopen-failed': 'The job closed this pull request and then found it should stay open, but could not open it again. Reopen it by hand if it is genuine.',
  'close-unconfirmed': 'The job asked for this pull request to be closed, but then could not confirm what happened: either the answer to the close request was lost, or the gateway record could not be read afterwards to check that the pull request is not the genuine one. It may be closed. Look at it, and reopen it if it is genuine. The branch is kept only for a claimed close (an unresolved stray past the window); a revoked stray whose close answer was lost may have its branch removed on the next run.',
};

export type AeepRepairLeaveReason = 'not-open' | 'not-aeep-head' | 'bound-genuine' | 'in-flight-window' | 'unresolved-within-window';

export type AeepRepairAction =
  | {
    kind: 'close'; number: number; reason: AeepRepairCloseReason; expectedHeadSha: string; requireDraft: boolean;
    /** The ledger key on the pull request's head, when it has one. The close step re-reads this key before closing. */
    key?: string;
    /** What the ledger said about that key when the plan was made (absent when the key was not in the ledger). */
    keyState?: AeepRepairJobState;
    keyBoundTo?: number;
  }
  | { kind: 'flag'; number: number; reason: AeepRepairFlagReason }
  | { kind: 'leave'; number: number; reason: AeepRepairLeaveReason };

export interface AeepRepairPlan {
  actions: AeepRepairAction[];
  ledgerAvailable: boolean;
  /** Listed items with no usable number (so no flag can name them). They are never acted on. */
  unnumberedMalformed: number;
}

/** Same rule as the pull-request observer: the numeric id of the bot account and the type `Bot`. */
function isGateway(pr: AeepRepairPullRequest, gatewayAuthorId: number): boolean {
  return pr.author.id === gatewayAuthorId && pr.author.type === 'Bot';
}

function inPinnedScope(pr: AeepRepairPullRequest, policy: AeepRepairPolicy): boolean {
  // The head ref itself is already pinned by the anchored `headPattern`, so it is not compared again here.
  return pr.base.repositoryId === policy.repositoryId && pr.head.repositoryId === policy.repositoryId &&
    pr.base.repository === policy.repository && pr.head.repository === policy.repository &&
    pr.base.ref === policy.baseBranch;
}

type LedgerIndex = Map<string, AeepRepairJobView | 'ambiguous'>;

function indexLedger(jobs: readonly AeepRepairJobView[]): LedgerIndex {
  const byKey: LedgerIndex = new Map();
  for (const job of jobs) {
    const seen = byKey.get(job.key);
    if (seen === undefined) byKey.set(job.key, job);
    else if (seen === 'ambiguous' || JSON.stringify(seen) !== JSON.stringify(job)) byKey.set(job.key, 'ambiguous');
  }
  return byKey;
}

/** Every pull request number any ledger job is bound to, in any state. Such a pull request is never closed. */
function boundNumbers(jobs: readonly AeepRepairJobView[]): Set<number> {
  const bound = new Set<number>();
  for (const job of jobs) {
    const n = job.boundPullRequestNumber;
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 1) bound.add(n);
  }
  return bound;
}

function isUsableNumber(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 1; }

/** Plans the repair. Pure: the same input gives the same plan. Unsure means flag, never close. */
export function planAeepPrRepair(ledger: AeepRepairLedgerSnapshot, pullRequests: readonly AeepRepairPullRequest[],
  policy: AeepRepairPolicy): AeepRepairPlan {
  const actions: AeepRepairAction[] = [];
  let unnumberedMalformed = 0;
  const index = ledger.ok ? indexLedger(ledger.jobs) : undefined;
  const bound = ledger.ok ? boundNumbers(ledger.jobs) : new Set<number>();
  const counts = new Map<number, number>();
  for (const pr of pullRequests) {
    const n = (pr as { number?: unknown } | null)?.number;
    if (isUsableNumber(n)) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  const handled = new Set<number>();

  for (const pr of pullRequests) {
    const n = (pr as { number?: unknown } | null)?.number;
    if (!isUsableNumber(n)) { unnumberedMalformed += 1; continue; }
    if (handled.has(n)) continue;
    handled.add(n);
    if ((counts.get(n) ?? 0) > 1) { actions.push({ kind: 'flag', number: n, reason: 'inconsistent-listing' }); continue; }
    if (pr.malformed === true) { actions.push({ kind: 'flag', number: n, reason: 'malformed-pull-request' }); continue; }
    try {
      actions.push(guardClose(planOne(pr, index, policy), bound));
    } catch {
      // One malformed item (for example a null head from a deleted fork) must not stop the other repairs.
      actions.push({ kind: 'flag', number: n, reason: 'malformed-pull-request' });
    }
  }

  return capCloses({ actions, ledgerAvailable: ledger.ok, unnumberedMalformed });
}

/** The last guards on every close: a bound pull request is never closed, and the head commit must be a full id. */
function guardClose(action: AeepRepairAction, bound: ReadonlySet<number>): AeepRepairAction {
  if (action.kind !== 'close') return action;
  if (bound.has(action.number)) return { kind: 'flag', number: action.number, reason: 'bound-elsewhere' };
  if (typeof action.expectedHeadSha !== 'string' || !commitIdPattern.test(action.expectedHeadSha)) {
    return { kind: 'flag', number: action.number, reason: 'invalid-head-sha' };
  }
  return action;
}

function planOne(pr: AeepRepairPullRequest, index: LedgerIndex | undefined, policy: AeepRepairPolicy): AeepRepairAction {
  if (pr.state !== 'open') return { kind: 'leave', number: pr.number, reason: 'not-open' };
  if (!pr.head.ref.startsWith('aeep/')) return { kind: 'leave', number: pr.number, reason: 'not-aeep-head' };
  if (!isGateway(pr, policy.gatewayAuthorId)) return planForeignPullRequest(pr, index);
  return planGatewayPullRequest(pr, index, policy);
}

/**
 * Decision: only the gateway may open `aeep/` heads, so a foreign author's pull request on one is closed whatever its
 * base or repository (a fork branch named `aeep/...` onto another base included). Three limits keep this safe: nothing
 * is closed without a readable ledger, a foreign pull request that is no longer a draft is flagged, as for the gateway,
 * and a foreign pull request whose head key is in the ledger in any state other than `revoked` or `cancelled` is flagged.
 * The last limit covers a wrong `gatewayAuthorId`: a genuine in-flight draft then looks foreign and must not be closed.
 */
function planForeignPullRequest(pr: AeepRepairPullRequest, index: LedgerIndex | undefined): AeepRepairAction {
  const flag = (reason: AeepRepairFlagReason): AeepRepairAction => ({ kind: 'flag', number: pr.number, reason });
  if (index === undefined) return flag('ledger-unavailable');
  if (!pr.draft) return flag('not-a-draft');
  const key = headPattern.test(pr.head.ref) ? pr.head.ref.slice('aeep/'.length) : undefined;
  const job = key === undefined ? undefined : index.get(key);
  if (job === 'ambiguous') return flag('ledger-ambiguous');
  if (job !== undefined && job.state !== 'revoked' && job.state !== 'cancelled') return flag('foreign-author-key-active');
  return { kind: 'close', number: pr.number, reason: 'foreign-author', expectedHeadSha: pr.headSha, requireDraft: true,
    ...(key === undefined ? {} : { key, keyState: job?.state, keyBoundTo: job?.boundPullRequestNumber }) };
}

function planGatewayPullRequest(pr: AeepRepairPullRequest, index: LedgerIndex | undefined,
  policy: AeepRepairPolicy): AeepRepairAction {
  const flag = (reason: AeepRepairFlagReason): AeepRepairAction => ({ kind: 'flag', number: pr.number, reason });
  if (index === undefined) return flag('ledger-unavailable');
  if (!headPattern.test(pr.head.ref)) return flag('unrecognised-head');
  const key = pr.head.ref.slice('aeep/'.length);
  if (!inPinnedScope(pr, policy)) return flag('outside-pinned-scope');
  // A person may have marked a genuine pull request ready, so a pull request that is not a draft is never closed.
  if (!pr.draft) return flag('not-a-draft');
  const job = index.get(key);
  if (job === undefined) return flag('unknown-key');
  if (job === 'ambiguous') return flag('ledger-ambiguous');
  const close = (reason: AeepRepairCloseReason): AeepRepairAction => ({ kind: 'close', number: pr.number, reason,
    expectedHeadSha: pr.headSha, requireDraft: true, key, keyState: job.state, keyBoundTo: job.boundPullRequestNumber });

  if (job.state === 'bound') {
    const boundTo = job.boundPullRequestNumber;
    if (!isUsableNumber(boundTo)) return flag('bound-number-missing');
    return pr.number === boundTo ? { kind: 'leave', number: pr.number, reason: 'bound-genuine' } : close('duplicate-of-bound');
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
      if (age < AEEP_PR_UNRESOLVED_WINDOW_MS) return { kind: 'leave', number: pr.number, reason: 'unresolved-within-window' };
      // The observer must have completed a read for this very key before the job closes its pull request.
      return policy.reconciledKeys?.has(key) === true ? close('unresolved-after-window') : flag('reconcile-not-confirmed');
    }
    default:
      return flag('unknown-state');
  }
}

/**
 * Milliseconds since the effect started, or undefined when the ledger gave no usable time: missing, not finite, zero or
 * negative (an unset value), or later than now (clock skew). Both times must come from one clock.
 */
export function windowAge(job: AeepRepairJobView, nowMs: number): number | undefined {
  const since = job.sinceMs;
  if (typeof since !== 'number' || !Number.isFinite(since) || since <= 0 || !Number.isFinite(nowMs) || since > nowMs) return undefined;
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

/**
 * Close-time check. Returns true only when the ledger, read again just now, still agrees with the plan: it is readable,
 * the key (if any) is in the state the plan saw and bound to the same number, and no job is bound to this pull request.
 */
export function ledgerStillAllowsClose(action: Extract<AeepRepairAction, { kind: 'close' }>, fresh: AeepRepairLedgerSnapshot): boolean {
  if (!fresh.ok) return false;
  if (boundNumbers(fresh.jobs).has(action.number)) return false;
  if (action.key === undefined) return true;
  const current = indexLedger(fresh.jobs).get(action.key);
  if (current === 'ambiguous') return false;
  return current?.state === action.keyState && current?.boundPullRequestNumber === action.keyBoundTo;
}


export type AeepBranchFlagReason =
  | 'unrecognised-branch' | 'protected-branch' | 'ledger-unavailable' | 'unknown-key' | 'ledger-ambiguous'
  | 'unresolved-time-unknown' | 'started-past-window' | 'reconcile-not-confirmed' | 'invalid-head-sha'
  | 'head-evidence-missing' | 'head-not-pushed-by-gateway' | 'delete-cap-exceeded';

/** What each branch flag means, in plain English, for the log line a person reads. */
export const AEEP_BRANCH_FLAG_MEANINGS: Readonly<Record<AeepBranchFlagReason, string>> = {
  'unrecognised-branch': 'The branch name does not have the shape the gateway writes (aeep/ and a 64-character key), so the job will not touch it. Check where it came from.',
  'protected-branch': 'The branch is the base branch the gateway targets, so the job will never delete it.',
  'ledger-unavailable': 'The job could not read its record of requests, so it deleted no branch. Check the gateway ledger.',
  'unknown-key': 'The branch name is not in the gateway record of requests. Check where it came from, and delete it by hand if it is a leftover.',
  'ledger-ambiguous': 'The gateway record holds conflicting entries for this branch. Compare them and decide by hand.',
  'unresolved-time-unknown': 'The record has no usable start time, so the job cannot tell how old the request is. Check the ledger.',
  'started-past-window': 'The gateway began opening a pull request for this branch more than 10 minutes ago and never recorded an answer. Look at the gateway log, then delete or bind by hand.',
  'reconcile-not-confirmed': 'The read-only check that matches lost answers to pull requests did not complete in this run, so the job left the branch alone. The next run deletes it if it is still a stray.',
  'invalid-head-sha': 'The branch head is not a full commit id, so the job will not delete it. Check the branch.',
  'head-evidence-missing': 'The job could not show who pushed this branch, or what commit the order approved, so it left the branch alone. Check it by hand.',
  'head-not-pushed-by-gateway': 'The branch head was not pushed by the gateway account and is not the commit the order approved, so someone else may have used it. Check it by hand before deleting.',
  'delete-cap-exceeded': 'The job planned more changes than its safety limit in one run, which is probably a bad read. Nothing more was deleted; the next run continues.',
};

export type AeepBranchLeaveReason = 'has-open-pull-request' | 'is-base-of-open-pull-request' | 'close-claim-open' | 'bound-genuine' | 'in-flight-window' | 'within-stray-window';

export type AeepBranchAction =
  | { kind: 'delete'; name: string; key: string; expectedHeadSha: string; keyState: AeepRepairJobState }
  | { kind: 'flag'; name: string; reason: AeepBranchFlagReason }
  | { kind: 'leave'; name: string; reason: AeepBranchLeaveReason };

/** What is known about who made a branch head. Both parts are optional: the plan asks for what it lacks. */
export interface AeepBranchEvidence {
  /** The head commit the order approved for this key, from the host's order source (the ledger keeps only a hash). */
  approvedHeadSha?: string;
  pushes?: BranchPushRecord;
}

export interface AeepStrayBranchInput {
  ledger: AeepRepairLedgerSnapshot;
  /** The open pull requests listed in this run. A branch that is the head or the base of any of them is never a stray. (The listing holds the pull requests on `aeep/` heads, so a stacked pull request on another head is caught only by the code host's own check at delete time.) */
  pullRequests: readonly AeepRepairPullRequest[];
  branches: readonly RemoteBranch[];
  policy: AeepRepairPolicy;
  /** Keyed by branch name. */
  evidence?: ReadonlyMap<string, AeepBranchEvidence>;
  /** How many deletes this run may still make. Deletes beyond it are flagged `delete-cap-exceeded`. */
  budget: number;
}

function sameCommit(a: string, b: string): boolean { return commitIdPattern.test(a) && commitIdPattern.test(b) && a.toLowerCase() === b.toLowerCase(); }

/**
 * Plans what to do with each branch `aeep/<key>` (ADR 0139, Decision 6). Pure. A branch is deleted only when every one of
 * these holds, and anything else is left or flagged for a person:
 * - the name is exactly `aeep/` and a 64-character lower-case key, and is not the base branch;
 * - no open pull request listed in this run has it as its head or as its base;
 * - no close claim for its key is `unconfirmed` or `closing`;
 * - the ledger is readable and knows the key, and the key is not bound to any pull request;
 * - the key was revoked or cancelled, or its request has stayed unresolved with the observer's completed read for that key;
 * - this run's reconcile step succeeded;
 * - the key is at least `AEEP_STRAY_BRANCH_WINDOW_MS` old, on the ledger's clock;
 * - the head is a full commit id, and either it is the commit the order approved, or the code host's push record shows
 *   every push to the branch was by the gateway account and the last one left it at this head.
 * Protection and the default branch are checked again by the adapter, which asks the code host.
 */
export function planAeepStrayBranches(input: AeepStrayBranchInput): AeepBranchAction[] {
  const { ledger, pullRequests, policy } = input;
  const index = ledger.ok ? indexLedger(ledger.jobs) : undefined;
  const openHeads = new Set<string>();
  const openBases = new Set<string>();
  for (const pr of pullRequests) {
    const head = (pr as { head?: { ref?: unknown } } | null)?.head?.ref;
    if (typeof head === 'string') openHeads.add(head);
    const base = (pr as { base?: { ref?: unknown } } | null)?.base?.ref;
    if (typeof base === 'string') openBases.add(base);
  }
  const actions = [...input.branches].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((branch): AeepBranchAction => {
    const flag = (reason: AeepBranchFlagReason): AeepBranchAction => ({ kind: 'flag', name: branch.name, reason });
    const leave = (reason: AeepBranchLeaveReason): AeepBranchAction => ({ kind: 'leave', name: branch.name, reason });
    if (typeof branch.name !== 'string') return { kind: 'flag', name: String(branch.name), reason: 'unrecognised-branch' };
    if (branch.name === policy.baseBranch) return flag('protected-branch');
    if (!headPattern.test(branch.name)) return flag('unrecognised-branch');
    if (openHeads.has(branch.name)) return leave('has-open-pull-request');
    if (openBases.has(branch.name)) return leave('is-base-of-open-pull-request');
    if (index === undefined) return flag('ledger-unavailable');
    const key = branch.name.slice('aeep/'.length);
    const job = index.get(key);
    if (job === undefined) return flag('unknown-key');
    if (job === 'ambiguous') return flag('ledger-ambiguous');
    if (job.state === 'bound' || job.boundPullRequestNumber !== undefined) return leave('bound-genuine');
    if (job.closeClaimOpen === true) return leave('close-claim-open');
    const age = windowAge(job, policy.nowMs);
    if (job.state === 'started') {
      if (age === undefined) return flag('unresolved-time-unknown');
      return age < AEEP_PR_UNRESOLVED_WINDOW_MS ? leave('in-flight-window') : flag('started-past-window');
    }
    if (job.state !== 'revoked' && job.state !== 'cancelled' && job.state !== 'unresolved') return flag('unresolved-time-unknown');
    if (age === undefined) return flag('unresolved-time-unknown');
    if (age < AEEP_STRAY_BRANCH_WINDOW_MS) return leave('within-stray-window');
    if (policy.reconcileSucceeded !== true) return flag('reconcile-not-confirmed');
    if (job.state === 'unresolved' && policy.reconciledKeys?.has(key) !== true) return flag('reconcile-not-confirmed');
    if (typeof branch.headSha !== 'string' || !commitIdPattern.test(branch.headSha)) return flag('invalid-head-sha');
    const evidence = input.evidence?.get(branch.name);
    const approved = evidence?.approvedHeadSha !== undefined && sameCommit(evidence.approvedHeadSha, branch.headSha);
    if (!approved) {
      const pushes = evidence?.pushes;
      if (pushes === undefined) return flag('head-evidence-missing');
      const byGateway = pushes.complete === true && pushes.actors.length > 0 && sameCommit(pushes.latestSha, branch.headSha) &&
        pushes.actors.every(a => a.id === policy.gatewayAuthorId && a.type === 'Bot');
      if (!byGateway) return flag('head-not-pushed-by-gateway');
    }
    return { kind: 'delete', name: branch.name, key, expectedHeadSha: branch.headSha, keyState: job.state };
  });
  let deletes = 0;
  return actions.map((a): AeepBranchAction => {
    if (a.kind !== 'delete') return a;
    deletes += 1;
    return deletes > Math.max(0, input.budget) ? { kind: 'flag', name: a.name, reason: 'delete-cap-exceeded' } : a;
  });
}

/** Delete-time check: the ledger, read again just now, must still show the key in the state the plan saw, unbound. */
export function ledgerStillAllowsBranchDelete(action: Extract<AeepBranchAction, { kind: 'delete' }>, fresh: AeepRepairLedgerSnapshot): boolean {
  if (!fresh.ok) return false;
  const current = indexLedger(fresh.jobs).get(action.key);
  if (current === undefined || current === 'ambiguous') return false;
  return current.state === action.keyState && current.boundPullRequestNumber === undefined && current.closeClaimOpen !== true;
}

export interface AeepBranchRunResult {
  /** True when the code host could not list the branches, so none was looked at. */
  listingFailed: boolean;
  deleted: string[];
  /** The commit each deleted branch pointed at, so a person can restore it (`git push origin <commit>:refs/heads/<branch>`). */
  deletedHeads: Array<{ name: string; headSha: string }>;
  /** Left alone at delete time: the ledger changed, or the code host refused (moved, gone, protected, now has a pull request). */
  skipped: string[];
  failed: string[];
  flagged: Array<{ name: string; reason: AeepBranchFlagReason }>;
}

/** The old-record cleanup the job runs at the start of each run. Each count is bounded by `AEEP_HOUSEKEEPING_MAX_PRUNE_PER_RUN`. */
export interface AeepRepairHousekeeping {
  /** Deletes spent revocation nonces too old to matter. Must never delete one a message could still be replayed against. */
  pruneRevocationNonces(nowMs: number): number;
  /** Deletes close claims in a final state past their retention. Never an unsettled one. */
  pruneCloseClaims(nowMs: number): number;
}

/** Reads the ledger. A throw or `{ ok: false }` both mean the ledger is unavailable. */
export interface AeepRepairLedgerReader { read(): Promise<AeepRepairLedgerSnapshot> }

/** Lists the open pull requests on `aeep/` heads in the pinned repository. */
export interface AeepRepairPullRequestSource { listOpenAeepPullRequests(): Promise<readonly AeepRepairPullRequest[]> }

/**
 * Runs the read-only observer so that a lost acknowledgement binds before the job repairs. Returns the ledger keys it
 * looked at, each with a completed read ("could not read" is not "found nothing"; a refused, inconsistent or failed look
 * leaves its key out). The job closes an `unresolved` stray only for a key in this set. A throw, or anything that is not
 * a set, means no key was looked at.
 */
export interface AeepRepairReconciler { reconcile(): Promise<ReadonlySet<string>> }

/**
 * Thrown by a sink's `close` when it failed before the close request was sent (for example the read before the close
 * failed). Nothing changed at the code host, so the job releases its claim and the next run tries again. Any other throw
 * from `close` means the request was sent and the answer was lost, which the job treats as a possible close.
 */
export class AeepNothingSentError extends Error {
  constructor(message = 'nothing was sent') { super(message); this.name = 'AeepNothingSentError'; }
}

export interface AeepRepairCloseRequest {
  number: number;
  reason: AeepRepairCloseReason;
  expectedHeadSha: string;
  /** When true the sink must refuse to close a pull request that is no longer a draft. */
  requireDraft: boolean;
}

/**
 * Sink contract. `close` re-reads the pull request and returns `skipped-changed`, without closing, when the head is
 * not `expectedHeadSha`, `requireDraft` is true and it is no longer a draft, or it is no longer open. The job re-reads
 * the ledger before every close call (see `ledgerStillAllowsClose`). For an `unresolved-after-window` close the atomic
 * claim (`AeepCloseClaims`) narrows the remaining gap between that read and the provider call; the other reasons rely on
 * the re-read, and on the re-read and reopen after the close.
 */
export interface AeepRepairSink {
  /** Throws `AeepNothingSentError` when it fails before the close request is sent; any other throw means the answer to a sent request was lost. */
  close(request: AeepRepairCloseRequest): Promise<'closed' | 'skipped-changed'>;
  /** Opens a pull request again after a close the job now doubts. True only when the provider's answer shows it open. */
  reopen(number: number): Promise<boolean>;
  /** Idempotent per (number, reason): the job runs every 15 minutes and must not repeat a notice. */
  flag(number: number, reason: AeepRepairFlagReason): Promise<void>;
}

/** The right to close one pull request on one key. `generation` rises with each claim, so a replaced holder cannot act. */
export interface AeepCloseClaimHandle { key: string; pullRequestNumber: number; generation: number }

/** Why a claim was not granted (the same words as the ledger's `AeepCloseClaimRefusal`). */
export type AeepCloseClaimRefusal = 'unknown-key' | 'in-flight' | 'within-window' | 'bound' | 'revoked' | 'number-bound-elsewhere' | 'live-claim' | 'unconfirmed';

/**
 * The atomic close claim (ADR 0139, Decision 6), backed by the ledger. Before closing a pull request whose key is
 * `unresolved` past the window, the job takes a claim: the ledger checks, in one transaction, that the key is still
 * unresolved past the window, is not bound and has no live claim, and records the claim with a generation. Only the
 * holder may close. `begin` is asked immediately before the provider call: it fails if a bind has landed since, and on
 * success it moves the claim to `closing`, so a claim whose settling write later fails is never taken over (it is treated
 * as an unconfirmed close). `complete` follows a close; `release` follows a close that was refused or never sent;
 * `markUnconfirmed` follows a close whose request was sent and whose answer was lost. An unconfirmed claim blocks a new
 * claim for that pull request for good: no code path lifts it, and a person deals with the pull request itself.
 * A job without this store never closes an unresolved stray.
 */
export interface AeepCloseClaims {
  claim(key: string, pullRequestNumber: number): Promise<{ kind: 'claimed'; claim: AeepCloseClaimHandle } | { kind: 'refused'; reason: AeepCloseClaimRefusal }>;
  begin(claim: AeepCloseClaimHandle): Promise<boolean>;
  complete(claim: AeepCloseClaimHandle): Promise<void>;
  release(claim: AeepCloseClaimHandle): Promise<void>;
  markUnconfirmed(claim: AeepCloseClaimHandle): Promise<void>;
}

export interface AeepRepairJobDeps {
  ledger: AeepRepairLedgerReader;
  /** Needed to close an `unresolved-after-window` stray. Without it that close is skipped, never made. */
  closeClaims?: AeepCloseClaims;
  pullRequests: AeepRepairPullRequestSource;
  sink: AeepRepairSink;
  /** Runs before the listing and the ledger read. Missing or failed means no key was looked at, so `unresolved-after-window` is flagged. */
  reconcile?: AeepRepairReconciler;
  policy: Omit<AeepRepairPolicy, 'nowMs' | 'reconciledKeys' | 'reconcileSucceeded'>;
  nowMs: () => number;
  /** Removes a stray `aeep/<key>` branch that has no open pull request. Without it the job never lists or deletes a branch. */
  branches?: RemoteBranchPort;
  /** The head commit the order approved for a key, from the host's order source. Absent or `undefined` means unknown. */
  approvedHeadSha?: (key: string) => Promise<string | undefined>;
  /** Prunes old spent nonces and settled claims at the start of each run, using `nowMs`. */
  housekeeping?: AeepRepairHousekeeping;
  /** The closing record for a revoked key: `record` is called after each confirmed `revoked-or-cancelled` close, for that
   * one pull request, with `listedAtMs` the time before this run's listing, unless the run was told to stop. It settles a
   * reassignment hold (issue #105) only through a later listing of the whole head in any state. A failure is ignored: the
   * hold stays, which is the safe side. `observeOpen` is called first, before any close or flag, for every open pull
   * request on a revoked key's head (`openOnRevokedKeys`), so a key that is already settled sees the reopen before a
   * re-close can hide it. A pull request whose observation fails is not closed in this run. */
  closeRecords?: { record(key: string, pullRequestNumber: number, listedAtMs: number): Promise<unknown>;
    observeOpen?(key: string, pullRequestNumber: number, listedAtMs: number): Promise<unknown> };
}

export interface AeepRepairRunResult {
  outcome: 'completed' | 'listing-failed';
  plan: AeepRepairPlan;
  reconciled: boolean;
  closed: number[];
  skipped: number[];
  flagged: number[];
  failed: number[];
  /** Present when the job was given housekeeping: how many old rows each pruning removed (0 when it failed). */
  pruned?: { revocationNonces: number; closeClaims: number };
  /** Present when the job was given a branch port and the run reached the branch step. */
  branches?: AeepBranchRunResult;
}

/**
 * The open pull requests in a listing that sit on the head of a key the ledger shows revoked, in the pinned repository
 * (head and base), by any author and in any draft state: what the observer's settlement read of that head would show
 * open. A fork is left out, as the settlement read leaves it out. Pure.
 */
export function openOnRevokedKeys(ledger: AeepRepairLedgerSnapshot, pullRequests: readonly AeepRepairPullRequest[],
  policy: Pick<AeepRepairPolicy, 'repository' | 'repositoryId'>): Array<{ key: string; number: number }> {
  if (!ledger.ok) return [];
  const revoked = new Set(ledger.jobs.filter(j => j.state === 'revoked').map(j => j.key));
  const seen = new Set<number>();
  const out: Array<{ key: string; number: number }> = [];
  for (const pr of pullRequests) {
    try {
      if (pr.malformed === true || !isUsableNumber(pr.number) || seen.has(pr.number) || pr.state !== 'open' || !headPattern.test(pr.head.ref)) continue;
      if (pr.head.repositoryId !== policy.repositoryId || pr.base.repositoryId !== policy.repositoryId ||
          pr.head.repository !== policy.repository || pr.base.repository !== policy.repository) continue;
      const key = pr.head.ref.slice('aeep/'.length);
      if (!revoked.has(key)) continue;
      seen.add(pr.number);
      out.push({ key, number: pr.number });
    } catch { /* a malformed entry is flagged by the plan */ }
  }
  return out;
}

/** Reconcile first, then repair: the job closes only what reconciliation could not bind. */
export async function runAeepPrRepair(deps: AeepRepairJobDeps, signal?: { readonly aborted: boolean }): Promise<AeepRepairRunResult> {
  const emptyPlan: AeepRepairPlan = { actions: [], ledgerAvailable: false, unnumberedMalformed: 0 };
  let pruned: AeepRepairRunResult['pruned'];
  if (deps.housekeeping !== undefined) {
    const prune = (step: () => number): number => { try { const n = step(); return Number.isSafeInteger(n) && n > 0 ? n : 0; } catch { return 0; } };
    const at = deps.nowMs();
    const housekeeping = deps.housekeeping;
    pruned = { revocationNonces: prune(() => housekeeping.pruneRevocationNonces(at)), closeClaims: prune(() => housekeeping.pruneCloseClaims(at)) };
  }
  let looked: ReadonlySet<string> = new Set();
  let reconciled = false;
  let reconcileSucceeded = false;
  if (deps.reconcile !== undefined) {
    try {
      const answer: unknown = await deps.reconcile.reconcile();
      if (answer instanceof Set) { looked = new Set([...answer].filter((k): k is string => typeof k === 'string')); reconciled = looked.size > 0; reconcileSucceeded = true; }
    } catch { looked = new Set(); reconciled = false; reconcileSucceeded = false; }
  }
  const empty = (outcome: AeepRepairRunResult['outcome']): AeepRepairRunResult =>
    ({ outcome, plan: emptyPlan, reconciled, closed: [], skipped: [], flagged: [], failed: [], ...(pruned === undefined ? {} : { pruned }) });
  let pullRequests: readonly AeepRepairPullRequest[];
  let listedAtMs: number;
  // Read before the listing starts, so the record can only say the listing is older than it is.
  try { listedAtMs = deps.nowMs(); pullRequests = await deps.pullRequests.listOpenAeepPullRequests(); } catch { return empty('listing-failed'); }
  let ledger: AeepRepairLedgerSnapshot;
  try { ledger = await deps.ledger.read(); } catch { ledger = { ok: false }; }
  const plan = planAeepPrRepair(ledger, pullRequests, { ...deps.policy, nowMs: deps.nowMs(), reconciledKeys: looked });
  const result: AeepRepairRunResult = { outcome: 'completed', plan, reconciled, closed: [], skipped: [], flagged: [], failed: [], ...(pruned === undefined ? {} : { pruned }) };
  const stopped = (): boolean => signal?.aborted === true;
  const unreported = new Set<number>();
  const observeOpen = deps.closeRecords?.observeOpen?.bind(deps.closeRecords);
  if (observeOpen !== undefined) {
    // Before any close: a key already settled must see the reopen, because a re-close would turn it back into a closed pull request.
    for (const seen of openOnRevokedKeys(ledger, pullRequests, deps.policy)) {
      if (stopped()) break;
      try { await observeOpen(seen.key, seen.number, listedAtMs); } catch { unreported.add(seen.number); }
    }
  }
  for (const action of plan.actions) {
    if (stopped()) break;
    if (action.kind === 'leave') continue;
    try {
      if (action.kind === 'flag') { await deps.sink.flag(action.number, action.reason); result.flagged.push(action.number); continue; }
      if (unreported.has(action.number)) { result.failed.push(action.number); continue; }
      let fresh: AeepRepairLedgerSnapshot;
      try { fresh = await deps.ledger.read(); } catch { fresh = { ok: false }; }
      if (stopped()) break;
      if (!ledgerStillAllowsClose(action, fresh)) { result.skipped.push(action.number); continue; }
      // The `unresolved-after-window` close is claimed first, atomically in the ledger, and only the holder may close. The other reasons take no claim: they rely on the re-read above and, after the close, on the re-read and the reopen.
      let claim: AeepCloseClaimHandle | undefined;
      const settleClaim = async (step: (claims: AeepCloseClaims, held: AeepCloseClaimHandle) => Promise<void>): Promise<void> => {
        if (claim === undefined || deps.closeClaims === undefined) return;
        // One retry. If both writes fail the claim stays `held` or `closing`: `closing` is never taken over, and `held` is only
        // reached here when the close was refused or never sent, so the lease running out frees it with nothing lost.
        try { await step(deps.closeClaims, claim); } catch { try { await step(deps.closeClaims, claim); } catch { /* left as it is */ } }
      };
      if (action.reason === 'unresolved-after-window') {
        if (deps.closeClaims === undefined || action.key === undefined) { result.skipped.push(action.number); continue; }
        const granted = await deps.closeClaims.claim(action.key, action.number);
        if (granted.kind === 'refused') {
          // An earlier close whose answer was lost is flagged again (once per pull request); any other refusal waits for the next run.
          if (granted.reason === 'unconfirmed') { await deps.sink.flag(action.number, 'close-unconfirmed'); result.flagged.push(action.number); } else result.skipped.push(action.number);
          continue;
        }
        claim = granted.claim;
        if (stopped()) { await settleClaim((c, h) => c.release(h)); break; }
        let stillHeld = false;
        try { stillHeld = await deps.closeClaims.begin(claim); } catch { await settleClaim((c, h) => c.release(h)); result.failed.push(action.number); continue; }
        if (!stillHeld) { await settleClaim((c, h) => c.release(h)); result.skipped.push(action.number); continue; }
      }
      let outcome: 'closed' | 'skipped-changed';
      try {
        outcome = await deps.sink.close({ number: action.number, reason: action.reason,
          expectedHeadSha: action.expectedHeadSha, requireDraft: action.requireDraft });
      } catch (error) {
        if (error instanceof AeepNothingSentError) {
          // The request never left, so nothing changed: give the claim back and let the next run try again. No flag.
          await settleClaim((c, h) => c.release(h));
          result.failed.push(action.number);
          continue;
        }
        // The request was sent and the answer was lost, so the pull request may be closed, and closed pull requests are never listed again.
        await settleClaim((c, h) => c.markUnconfirmed(h));
        await deps.sink.flag(action.number, 'close-unconfirmed');
        result.failed.push(action.number);
        continue;
      }
      if (outcome !== 'closed') { await settleClaim((c, h) => c.release(h)); result.skipped.push(action.number); continue; }
      await settleClaim((c, h) => c.complete(h));
      // The ledger can change between the re-read and the provider call. If the number is bound now, give it back.
      let after: AeepRepairLedgerSnapshot;
      try { after = await deps.ledger.read(); } catch { after = { ok: false }; }
      if (!after.ok) {
        // Without the ledger the job cannot tell whether the number is bound now, so it must not record a clean close.
        await deps.sink.flag(action.number, 'close-unconfirmed');
        result.failed.push(action.number);
        continue;
      }
      if (boundNumbers(after.jobs).has(action.number)) {
        const reopened = await deps.sink.reopen(action.number).catch(() => false);
        if (reopened) { result.skipped.push(action.number); continue; }
        // A bound pull request stays closed: only a person can put it right, and only open ones are listed next run.
        await deps.sink.flag(action.number, 'reopen-failed');
        result.failed.push(action.number);
        continue;
      }
      result.closed.push(action.number);
      const key = action.key;
      // Only the pull request this run closed is recorded: the open-only listing says nothing about closed ones, so the whole key settles only from a listing of the head in any state.
      // A run told to stop may have been overtaken by a newer one, whose listing is then older than this close: it records nothing.
      if (action.reason === 'revoked-or-cancelled' && key !== undefined && deps.closeRecords !== undefined && !stopped()) {
        await deps.closeRecords.record(key, action.number, listedAtMs).catch(() => undefined);
      }
    } catch { result.failed.push(action.number); }
  }
  if (deps.branches !== undefined && !stopped()) {
    const planned = plan.actions.filter(a => a.kind === 'close').length;
    result.branches = await runStrayBranches(deps, deps.branches, pullRequests, looked, reconcileSucceeded,
      Math.max(0, AEEP_PR_REPAIR_MAX_CLOSES_PER_RUN - planned), stopped);
  }
  return result;
}

/** The branch step: list, plan, look up what the plan lacks, plan again, then delete one by one with a ledger re-check. */
async function runStrayBranches(deps: AeepRepairJobDeps, port: RemoteBranchPort, pullRequests: readonly AeepRepairPullRequest[],
  looked: ReadonlySet<string>, reconcileSucceeded: boolean, budget: number, stopped: () => boolean): Promise<AeepBranchRunResult> {
  const out: AeepBranchRunResult = { listingFailed: false, deleted: [], deletedHeads: [], skipped: [], failed: [], flagged: [] };
  let branches: readonly RemoteBranch[];
  try { branches = await port.listBranches('aeep/'); } catch { out.listingFailed = true; return out; }
  if (!Array.isArray(branches)) { out.listingFailed = true; return out; }
  const readLedger = async (): Promise<AeepRepairLedgerSnapshot> => { try { return await deps.ledger.read(); } catch { return { ok: false }; } };
  const policy: AeepRepairPolicy = { ...deps.policy, nowMs: deps.nowMs(), reconciledKeys: looked, reconcileSucceeded };
  const ledger = await readLedger();
  const evidence = new Map<string, AeepBranchEvidence>();
  const first = planAeepStrayBranches({ ledger, pullRequests, branches, policy, budget });
  // The candidates start at a different place each run (one step per interval), so branches that stay flagged run after run,
  // such as one pushed by someone else, cannot use up every lookup and starve the ones behind them.
  const candidates = first.filter(a => a.kind === 'flag' && a.reason === 'head-evidence-missing');
  const offset = candidates.length === 0 ? 0 : Math.floor(Math.max(0, policy.nowMs) / AEEP_PR_REPAIR_INTERVAL_MS) % candidates.length;
  let lookups = 0;
  for (const action of [...candidates.slice(offset), ...candidates.slice(0, offset)]) {
    if (stopped() || lookups >= AEEP_STRAY_BRANCH_LOOKUPS_PER_RUN) break;
    lookups += 1;
    const headSha = branches.find(b => b.name === action.name)?.headSha ?? '';
    const found: AeepBranchEvidence = {};
    try { const approved = await deps.approvedHeadSha?.(action.name.slice('aeep/'.length)); if (typeof approved === 'string') found.approvedHeadSha = approved; } catch { /* unknown */ }
    if (found.approvedHeadSha === undefined || !sameCommit(found.approvedHeadSha, headSha)) {
      try { found.pushes = await port.readBranchPushes(action.name); } catch { /* unknown */ }
    }
    evidence.set(action.name, found);
  }
  const actions = planAeepStrayBranches({ ledger, pullRequests, branches, policy, evidence, budget });
  for (const action of actions) {
    if (action.kind === 'flag') out.flagged.push({ name: action.name, reason: action.reason });
  }
  for (const action of actions) {
    if (action.kind !== 'delete') continue;
    if (stopped()) break;
    try {
      if (!ledgerStillAllowsBranchDelete(action, await readLedger())) { out.skipped.push(action.name); continue; }
      if (stopped()) break;
      const outcome: BranchDeleteOutcome = await port.deleteBranch({ name: action.name, expectedHeadSha: action.expectedHeadSha });
      if (outcome === 'deleted') { out.deleted.push(action.name); out.deletedHeads.push({ name: action.name, headSha: action.expectedHeadSha }); } else out.skipped.push(action.name);
    } catch { out.failed.push(action.name); }
  }
  return out;
}

/** Starts and stops a repeating task, and supplies the one-shot timer the run timeout needs. */
export interface AeepRepairScheduler {
  every(intervalMs: number, task: () => Promise<void>): { stop(): void };
  after(delayMs: number, task: () => void): { cancel(): void };
}

/**
 * Registers the job at the named interval. A run still going when the next tick fires makes that tick a no-op, but a
 * run that does not settle within `AEEP_PR_REPAIR_RUN_TIMEOUT_MS` counts as failed: it is told to stop and the next
 * tick may start. A close already in flight is still guarded by the close-time ledger re-check and the sink's checks.
 */
export function startAeepPrRepairJob(scheduler: AeepRepairScheduler, deps: AeepRepairJobDeps,
  onResult: (result: AeepRepairRunResult) => void = () => undefined,
  onTimeout: () => void = () => undefined): { stop(): void } {
  let running = false;
  return scheduler.every(AEEP_PR_REPAIR_INTERVAL_MS, async () => {
    if (running) return;
    running = true;
    const controller = new AbortController();
    let timer: { cancel(): void } | undefined;
    try {
      const timeout = new Promise<'timeout'>(resolve => { timer = scheduler.after(AEEP_PR_REPAIR_RUN_TIMEOUT_MS, () => resolve('timeout')); });
      const outcome = await Promise.race([runAeepPrRepair(deps, controller.signal), timeout]);
      if (outcome === 'timeout') { controller.abort(); onTimeout(); } else onResult(outcome);
    } catch { /* a failed run is retried at the next tick */ } finally { timer?.cancel(); running = false; }
  });
}
