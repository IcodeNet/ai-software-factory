import { z } from 'zod';
import { gatewayRequestUrl } from '../../lib/gateway-url';
import { quotedAddress, withoutUserinfo } from '../../mcp/safe-text';
import { DEFAULT_GATEWAY_URL, isLoopbackUrl } from '../../ui/server';
import { contextEnv } from '../env-file';
import { sharedSecretFix } from '../fixes';
import { UsageError, type CliContext, type CommandResult, type Problem } from '../types';

export interface AeepClearHoldData {
  jobId: string;
  operator: string;
  /** `cleared`, `already-settled` (the first settlement stands and nothing changed), or absent when nothing was cleared. */
  outcome?: 'cleared' | 'already-settled';
  /** The settled outcome when the hold was already settled before this command. */
  settledAs?: string;
  clearedAtMs?: number;
}

const OPERATOR_ID = /^[A-Za-z0-9._-]{1,64}$/;
const JOB_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const TIMEOUT_MS = 10_000;
/** The gateway and this command must hold the same value, so the value is made once into a file and read back. */
const TOKEN_FIX = `${sharedSecretFix('AEEP_OPERATOR_TOKEN').split('   # ')[0] ?? ''}   # paste this same line in the shell that starts the gateway and in this shell; restart the gateway`;
const USAGE = 'npm run factory -- aeep clear-hold --job <job id> --operator <your handle> --reason "<why it is safe to reassign>"';

/** What each refusal means, in plain words, with what to do next. */
const REFUSALS: Record<string, Problem> = {
  'unknown-job': { message: 'the gateway has no AEEP dispatch with that job id', fix: 'copy the job id from the status read (`jobId`) and run the command again' },
  'not-revoked': { message: 'the task is not revoked, so there is no reassignment hold to clear', fix: 'nothing to do; AEEP revokes the task first, and only then can a hold exist' },
  'nothing-started': { message: 'no attempt started before the revocation, so the acknowledgement already said no effect started and there is no hold', fix: 'nothing to do; AEEP may reassign' },
  'in-flight': { message: 'the gateway\'s calls for this attempt may still be running (they started less than 10 minutes ago and have not ended)', fix: 'wait until 10 minutes after the attempt started, then run the same command again' },
};

/** What each settled outcome or status code means, in plain words; the command prints the code with its meaning beside it. */
export const OUTCOME_MEANINGS: Record<string, string> = {
  'did-not-land': 'evidence showed no pull request on the key, so AEEP may reassign',
  'closed-by-repair': 'every pull request on the key was closed by the repair job, so AEEP may reassign',
  'cleared-by-operator': 'a person cleared the hold, so AEEP may reassign',
  'landed-and-bound': 'a pull request is bound to the revoked key, so the hold stands until a person clears it',
  'landed-after-settlement': 'a pull request was seen on the key after it was settled or cleared, so the hold stands again until a person clears it',
};

/** The code with its plain meaning, such as "cleared-by-operator (a person cleared the hold, so AEEP may reassign)". */
export function explainOutcome(code: string): string {
  const meaning = OUTCOME_MEANINGS[code];
  return meaning === undefined ? code.slice(0, 80) : `${code} (${meaning})`;
}

const answerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cleared'), clearedAtMs: z.number() }),
  z.object({ kind: z.literal('already-settled'), outcome: z.string() }),
  z.object({ kind: z.literal('refused'), reason: z.string() }),
  z.object({ kind: z.enum(['unauthenticated', 'invalid', 'unavailable']) }),
]);

/**
 * Clears an AEEP reassignment hold (issue #105): after a revoked "started" attempt, a person who has checked the code
 * host says it is safe to reassign, with a reason. It posts to the gateway's recovery route on this machine, built like
 * `ui` and `mcp`: the gateway address must be loopback, and the shared token is read from the settings and sent only as
 * a header, never printed. The gateway records who, when and why in the ledger. A refusal leaves the hold in place. The
 * gateway commits before it answers, so when the request may have reached it and the answer was lost or unclear, the
 * command says the outcome is unknown instead of "unchanged"; repeating it is safe and shows which it was.
 */
export async function aeepClearHoldCommand(context: CliContext, options: { job?: string; operator?: string; reason?: string },
  fetchImpl: typeof fetch = fetch): Promise<CommandResult<AeepClearHoldData>> {
  const { job, operator, reason } = options;
  if (job === undefined || operator === undefined || reason === undefined) throw new UsageError('aeep clear-hold needs --job, --operator and --reason', USAGE);
  if (!JOB_ID.test(job)) throw new UsageError(`--job "${job.slice(0, 80)}" is not a job id`, USAGE);
  if (!OPERATOR_ID.test(operator)) throw new UsageError('--operator must be your handle: 1 to 64 letters, digits, dots, dashes or underscores (not an email address)', USAGE);
  if (!reason.trim() || reason.length > 500) throw new UsageError('--reason must say, in 1 to 500 characters, why the task is safe to reassign', USAGE);
  const env = contextEnv(context);
  const gatewayUrl = env.GATEWAY_URL ?? DEFAULT_GATEWAY_URL;
  if (!isLoopbackUrl(gatewayUrl)) throw new UsageError(`GATEWAY_URL must point at this machine (127.0.0.1 or localhost), so the operator token never leaves it; got ${quotedAddress(gatewayUrl)}`, `export GATEWAY_URL=${DEFAULT_GATEWAY_URL}   # this shell session only`);
  const data: AeepClearHoldData = { jobId: job, operator };
  const fail = (problem: Problem): CommandResult<AeepClearHoldData> => ({ command: 'aeep clear-hold', exitCode: 1, data, problems: [problem] });
  const unknown = (what: string): CommandResult<AeepClearHoldData> => fail({ message: `${what}, so the outcome is unknown: the hold may have been cleared. Check the status before retrying`,
    fix: `npm run factory -- aeep clear-hold --job ${job} --operator <your handle> --reason "<why>"   # safe to repeat: it answers "already settled as cleared-by-operator" (a person cleared the hold) if the clearance was recorded` });
  const raw = env.AEEP_OPERATOR_TOKEN?.trim();
  const token = raw === undefined || raw === '' || raw === 'none' ? undefined : raw;
  if (token === undefined) return fail({ message: 'AEEP_OPERATOR_TOKEN is not set in .env or this shell, so no hold can be cleared', fix: TOKEN_FIX });
  let response: Response;
  try {
    response = await fetchImpl(gatewayRequestUrl(gatewayUrl, `/aeep/v1/operator/holds/${encodeURIComponent(job)}/clear`), {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'x-aeep-operator': operator, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ reason }), redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    // Only a refused connection proves that nothing was sent; a timeout or a broken connection may follow a committed clearance.
    if (refusedConnection(error)) return fail({ message: `the gateway at ${withoutUserinfo(gatewayUrl)} is not listening, so nothing was sent; the hold is unchanged`, fix: 'npm run dev   # starts the gateway; or set GATEWAY_URL to where it listens' });
    return unknown(`the gateway at ${withoutUserinfo(gatewayUrl)} did not answer in time or the connection broke`);
  }
  let answer: z.infer<typeof answerSchema> | undefined;
  try { const parsed = answerSchema.safeParse(await response.json()); answer = parsed.success ? parsed.data : undefined; } catch { answer = undefined; }
  if (response.status === 401) return fail({ message: 'the gateway refused the operator token (401); the hold is unchanged', fix: 'export the gateway\'s AEEP_OPERATOR_TOKEN in this shell or .env, then run the command again' });
  if (answer?.kind === 'cleared') return { command: 'aeep clear-hold', exitCode: 0, data: { ...data, outcome: 'cleared', clearedAtMs: answer.clearedAtMs }, problems: [] };
  if (answer?.kind === 'already-settled') return { command: 'aeep clear-hold', exitCode: 0, data: { ...data, outcome: 'already-settled', settledAs: answer.outcome }, problems: [],
    notes: [{ message: `the hold was already settled as ${explainOutcome(answer.outcome)}; nothing changed`, fix: 'nothing to do; the status read reports it' }] };
  if (answer?.kind === 'refused') return fail(REFUSALS[answer.reason] ?? { message: `the gateway refused: ${answer.reason.slice(0, 80)}`, fix: 'read the gateway log for the job id' });
  if (response.status === 404) return fail({ message: 'the gateway does not serve the AEEP recovery route (404): AEEP_OPERATOR_TOKEN is not set where the gateway runs, or the route is not mounted', fix: TOKEN_FIX });
  if (answer?.kind === 'invalid') return fail({ message: `the gateway answered ${response.status} (invalid); the hold is unchanged`, fix: 'npm run factory -- doctor   # checks the setup and gives a fix for each problem' });
  return unknown(`the gateway answered ${response.status}${answer === undefined ? '' : ` (${answer.kind})`}`);
}

function refusedConnection(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ECONNREFUSED';
}
