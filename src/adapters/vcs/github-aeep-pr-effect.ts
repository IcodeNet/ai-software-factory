import path from 'node:path';
import { z } from 'zod';
import type { AeepEffectPort, AeepEffectStep } from '../../gateway/aeep-pr-gateway';
import type { Dispatch } from '../../gateway/aeep-receipt';
import type { AeepPrIntent } from '../../ledger/job-ledger';
import type { CommandRunner } from '../../lib/run-command';
import { cliEnv } from '../../vcs/pull-request';

const GATEWAY_DOC = 'https://github.com/IcodeNet/ai-software-factory/blob/main/docs/architecture/aeep-pr-gateway.md';
const slug = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const hex40 = /^[a-f0-9]{40}$/;
const hex64 = /^[a-f0-9]{64}$/;
const jobIdPattern = /^[A-Za-z0-9_.:-]{1,256}$/;
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const refResponse = z.object({ ref: z.string(), object: z.object({ sha: z.string() }) });
const side = z.object({ ref: z.string(), sha: z.string(), repo: z.object({ id: positive, full_name: z.string() }) });
const pullResponse = z.object({ number: positive, draft: z.boolean(), body: z.string().nullable(), state: z.string(), base: side, head: side });

export interface GitHubAeepEffectSettings {
  repository: string;
  repositoryId: number;
  /** The approved base branch. A pull request is only ever opened onto it. */
  baseBranch: string;
  trustedDirectory: string;
  token: string;
  timeoutMs: number;
}

/** The marker the effect writes into the pull request body. The read-back and a person can match on it. */
export function aeepPrMarker(intent: Pick<AeepPrIntent, 'dispatchKey' | 'payloadSha256' | 'jobId'>): string {
  return `<!-- aeep-gateway key=${intent.dispatchKey} payload=${intent.payloadSha256} job=${intent.jobId} -->`;
}

/**
 * The provider side of the single-writer gateway (ADR 0139). It makes the calls the gateway lists: read the base branch, create the
 * branch `aeep/<key>` at the approved head commit, open a DRAFT pull request onto the approved base, and read it back. Each is its own step, so the gateway re-checks authority, the deadline and the fence before each one.
 * It never retries, never moves an existing branch and never opens a pull request that is not a draft. A call that
 * does not look exactly right throws, which the gateway records as unresolved; the repair job then deals with any
 * stray draft. The gateway checks authority and the fence before each call, so this adapter holds no decision logic.
 * Nothing mounts it unless the switch `AEEP_PR_GATEWAY_ENABLED` is on.
 */
/** The longest one code-host call may run. A call started before the deadline may outlive it by at most this much, so
 * the settlement quiet period (`AEEP_SETTLEMENT_QUIET_MS`) must stay well above it; a test pins that. */
export const AEEP_EFFECT_MAX_CALL_TIMEOUT_MS = 30_000;

export function createGitHubAeepPrEffect(settings: GitHubAeepEffectSettings, runner: CommandRunner,
  env: NodeJS.ProcessEnv = process.env): AeepEffectPort {
  if (!slug.test(settings.repository) || settings.repository.split('/').some(s => s === '.' || s === '..') ||
      settings.repository.length > 200 || !Number.isSafeInteger(settings.repositoryId) || settings.repositoryId < 1 ||
      typeof settings.baseBranch !== 'string' || !/^[A-Za-z0-9_./-]{1,255}$/.test(settings.baseBranch) ||
      settings.baseBranch.includes('..') || !path.isAbsolute(settings.trustedDirectory) ||
      typeof settings.token !== 'string' || !settings.token.trim() ||
      !Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs < 1 || settings.timeoutMs > AEEP_EFFECT_MAX_CALL_TIMEOUT_MS)
    throw new Error('Invalid PR effect configuration');
  const scope = Object.freeze({ ...settings });
  const childEnv = Object.freeze({ ...cliEnv({ provider: 'github', token: scope.token }, env),
    GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' });
  const owner = scope.repository.split('/')[0];

  async function api(method: 'GET' | 'POST', endpoint: string, signal: AbortSignal, fields: string[] = []): Promise<unknown> {
    // Checked as the last step before a request that changes anything, so a cancel or the deadline stops it.
    if (method === 'POST' && signal.aborted) throw new Error('cancelled');
    const args = ['api', '--hostname', 'github.com', '--method', method, endpoint, ...fields];
    const response = await runner('gh', args, { cwd: scope.trustedDirectory, timeoutMs: scope.timeoutMs, env: childEnv });
    if (response.exitCode !== 0 || response.stdout.length > 1_000_000) throw new Error('provider call failed');
    return JSON.parse(response.stdout);
  }

  /** Every field of the request must agree with the dispatch the gateway authorised, or nothing is sent. */
  function checked(dispatch: Dispatch, intent: AeepPrIntent): string {
    if (intent.dispatchKey !== dispatch.key || intent.payloadSha256 !== dispatch.payloadSha256 ||
        !hex64.test(intent.dispatchKey) || !hex64.test(intent.payloadSha256) || !hex40.test(intent.baseSha) ||
        !hex40.test(intent.headSha) || intent.baseSha === intent.headSha || intent.baseSha !== dispatch.order.baseSha ||
        intent.repository !== scope.repository || dispatch.order.repository !== scope.repository ||
        !jobIdPattern.test(intent.jobId)) throw new Error('request does not match the approved scope');
    return 'aeep/' + intent.dispatchKey;
  }

  /** A step of its own, so the gateway re-checks authority, the deadline and the fence straight before the create. */
  async function readBase(intent: AeepPrIntent, signal: AbortSignal): Promise<void> {
    // A read, not a lock: a base that moves later is caught by the observer, and the repair job closes the draft.
    const base = refResponse.parse(await api('GET', `repos/${scope.repository}/git/ref/heads/${encodeURI(scope.baseBranch)}`, signal));
    if (base.object.sha !== intent.baseSha) throw new Error('base moved');
  }

  async function pushRef(branch: string, intent: AeepPrIntent, signal: AbortSignal): Promise<void> {
    const created = refResponse.parse(await api('POST', `repos/${scope.repository}/git/refs`, signal,
      ['-f', `ref=refs/heads/${branch}`, '-f', `sha=${intent.headSha}`]));
    if (created.ref !== `refs/heads/${branch}` || created.object.sha !== intent.headSha) throw new Error('branch not at the approved head');
  }

  function matches(pull: z.infer<typeof pullResponse>, branch: string, intent: AeepPrIntent): boolean {
    return pull.draft && pull.state === 'open' && pull.base.ref === scope.baseBranch && pull.head.ref === branch &&
      pull.base.repo.id === scope.repositoryId && pull.head.repo.id === scope.repositoryId &&
      pull.base.repo.full_name === scope.repository && pull.head.repo.full_name === scope.repository &&
      pull.head.sha === intent.headSha && (pull.body ?? '').includes(aeepPrMarker(intent));
  }

  async function open(branch: string, intent: AeepPrIntent, signal: AbortSignal): Promise<void> {
    const pull = pullResponse.parse(await api('POST', `repos/${scope.repository}/pulls`, signal, [
      '-f', `title=Draft pull request opened by the AEEP gateway (job ${intent.jobId})`, '-f', `head=${branch}`, '-f', `base=${scope.baseBranch}`,
      '-f', `body=${aeepPrMarker(intent)}\nThis draft pull request was opened automatically by the AEEP gateway for one approved job. Once the required gateway check is added, it will have to pass before this can merge. More: ${GATEWAY_DOC}`,
      '-F', 'draft=true']));
    if (!matches(pull, branch, intent)) throw new Error('opened pull request does not match');
  }

  async function readBack(branch: string, intent: AeepPrIntent, signal: AbortSignal): Promise<void> {
    const list = await api('GET', `repos/${scope.repository}/pulls?state=open&base=${encodeURIComponent(scope.baseBranch)}&per_page=10&head=${encodeURIComponent(owner + ':' + branch)}`, signal);
    if (!Array.isArray(list) || list.length !== 1) throw new Error('expected exactly one open pull request');
    if (!matches(pullResponse.parse(list[0]), branch, intent)) throw new Error('read-back does not match');
  }

  return {
    readiness: () => ({ ready: true }),
    steps: Object.freeze(['read-base', 'push-ref', 'open-pull-request', 'read-back'] as const) as readonly AeepEffectStep[],
    async call(step, dispatch, intent, signal): Promise<void> {
      if (signal.aborted) throw new Error('cancelled');
      const branch = checked(dispatch, intent);
      if (step === 'read-base') return readBase(intent, signal);
      if (step === 'push-ref') return pushRef(branch, intent, signal);
      if (step === 'open-pull-request') return open(branch, intent, signal);
      if (step === 'read-back') return readBack(branch, intent, signal);
      throw new Error('unknown step');
    },
  };
}
