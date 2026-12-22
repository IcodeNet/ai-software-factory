import express from 'express';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AEEP_PR_UNRESOLVED_WINDOW_MS } from '../../gateway/aeep-pr-repair';
import { createAeepRecoveryRouter } from '../../gateway/aeep-recovery-http';
import { AeepSettlementCore } from '../../gateway/aeep-settlement';
import { HOLD_END_MS, HOLD_JOB, makeHeldLedger } from '../../gateway/__mocks__/makeMockAeepHold.mock';
import { makeMockCliContext } from '../__mocks__/makeMockCliContext.mock';
import { formatText } from '../format';
import { runCli } from '../run';
import { UsageError } from '../types';
import { aeepClearHoldCommand, explainOutcome } from './aeep';

const TOKEN = 'test-operator-token-0001';
const AT = HOLD_END_MS + AEEP_PR_UNRESOLVED_WINDOW_MS;
const OPTIONS = { job: HOLD_JOB, operator: 'ops-amy', reason: 'the code host shows no branch and no pull request' };
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

/** A real gateway route on 127.0.0.1 over an invented held ledger. */
async function gateway(operatorToken: string | undefined) {
  const held = makeHeldLedger();
  const logger = { info: vi.fn(), warn: vi.fn() };
  const app = express().use(createAeepRecoveryRouter({ operatorToken, settlement: new AeepSettlementCore(held.ledger, undefined, () => AT), logger, nowMs: () => AT }));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  closers.push(() => { server.close(); held.ledger.close(); });
  return { ...held, logger, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const json = (status: number, body: unknown) => vi.fn<typeof fetch>(async () => new Response(JSON.stringify(body), { status }));

describe('aeep clear-hold against the recovery route', () => {
  it('should clear the hold, let the gateway log who and when, and leave the status read reporting cleared-by-operator', async () => {
    const gw = await gateway(TOKEN);
    const result = await aeepClearHoldCommand(makeMockCliContext({ env: { GATEWAY_URL: gw.url, AEEP_OPERATOR_TOKEN: TOKEN } }), OPTIONS);
    expect(result).toEqual({ command: 'aeep clear-hold', exitCode: 0, data: { jobId: HOLD_JOB, operator: 'ops-amy', outcome: 'cleared', clearedAtMs: AT }, problems: [] });
    expect(formatText(result)).toBe(`cleared the reassignment hold for job ${HOLD_JOB} as ops-amy; the status read now reports cleared-by-operator (a person cleared the hold, so AEEP may reassign)`);
    expect(gw.logger.info).toHaveBeenCalledTimes(1);
    expect(gw.ledger.readAeepSettlement(gw.dispatch.key)).toMatchObject({ outcome: 'cleared-by-operator', operator: 'ops-amy', reason: OPTIONS.reason, settledAtMs: AT });
    expect(gw.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('cleared-by-operator');
  });

  it('should fail closed with a wrong token and never print it', async () => {
    const gw = await gateway(TOKEN);
    const result = await aeepClearHoldCommand(makeMockCliContext({ env: { GATEWAY_URL: gw.url, AEEP_OPERATOR_TOKEN: 'test-wrong-token-00002' } }), OPTIONS);
    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.message).toBe('the gateway refused the operator token (401); the hold is unchanged');
    expect(JSON.stringify(result)).not.toContain('test-wrong-token-00002');
    expect(gw.ledger.statusAeepDispatch(HOLD_JOB)?.revokedEffect).toBe('effect-may-be-in-flight');
  });

  it('should fail closed when the gateway serves no recovery route', async () => {
    const gw = await gateway(undefined);
    const result = await aeepClearHoldCommand(makeMockCliContext({ env: { GATEWAY_URL: gw.url, AEEP_OPERATOR_TOKEN: TOKEN } }), OPTIONS);
    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.message).toContain('does not serve the AEEP recovery route (404)');
  });

  it('should report an already settled hold as a note with exit 0', async () => {
    const gw = await gateway(TOKEN);
    const context = makeMockCliContext({ env: { GATEWAY_URL: gw.url, AEEP_OPERATOR_TOKEN: TOKEN } });
    await aeepClearHoldCommand(context, OPTIONS);
    const again = await aeepClearHoldCommand(context, { ...OPTIONS, reason: 'second try' });
    expect(again).toMatchObject({ exitCode: 0, data: { outcome: 'already-settled', settledAs: 'cleared-by-operator' }, notes: [{ message: 'the hold was already settled as cleared-by-operator (a person cleared the hold, so AEEP may reassign); nothing changed' }] });
    expect(gw.ledger.readAeepSettlement(gw.dispatch.key)?.reason).toBe(OPTIONS.reason);
  });
});

describe('aeep clear-hold checks before it sends anything', () => {
  it('should refuse without the operator token and send nothing', async () => {
    const fetchImpl = json(200, {});
    const result = await aeepClearHoldCommand(makeMockCliContext({ env: {} }), OPTIONS, fetchImpl);
    expect(result.exitCode).toBe(1);
    expect(result.problems[0]?.message).toBe('AEEP_OPERATOR_TOKEN is not set in .env or this shell, so no hold can be cleared');
    expect(result.problems[0]?.fix).toContain('export AEEP_OPERATOR_TOKEN="$(cat ~/.config/ai-software-factory/aeep_operator_token)"');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('should refuse a gateway address that is not this machine', async () => {
    const fetchImpl = json(200, {});
    await expect(aeepClearHoldCommand(makeMockCliContext({ env: { GATEWAY_URL: 'https://gateway.example.com', AEEP_OPERATOR_TOKEN: TOKEN } }), OPTIONS, fetchImpl)).rejects.toThrow(UsageError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    [{ ...OPTIONS, reason: undefined }], [{ ...OPTIONS, operator: 'amy@example.com' }], [{ ...OPTIONS, reason: '  ' }], [{ ...OPTIONS, job: '../x' }],
  ])('should be a usage error for %j', async (options) => {
    await expect(aeepClearHoldCommand(makeMockCliContext({ env: { AEEP_OPERATOR_TOKEN: TOKEN } }), options, json(200, {}))).rejects.toThrow(UsageError);
  });

  it('should explain a refusal and an unreachable gateway', async () => {
    const context = makeMockCliContext({ env: { AEEP_OPERATOR_TOKEN: TOKEN } });
    expect((await aeepClearHoldCommand(context, OPTIONS, json(409, { kind: 'refused', reason: 'in-flight' }))).problems[0]?.fix)
      .toBe('wait until 10 minutes after the attempt started, then run the same command again');
    const refused = vi.fn<typeof fetch>(async () => { throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect'), { code: 'ECONNREFUSED' }) }); });
    expect((await aeepClearHoldCommand(context, OPTIONS, refused)).problems[0]?.message).toBe('the gateway at http://127.0.0.1:3000 is not listening, so nothing was sent; the hold is unchanged');
    expect((await aeepClearHoldCommand(context, OPTIONS, json(400, { kind: 'invalid' }))).problems[0]?.message).toBe('the gateway answered 400 (invalid); the hold is unchanged');
  });

  it('should say the outcome is unknown when the request may have reached the gateway and the answer was lost or unclear', async () => {
    const context = makeMockCliContext({ env: { AEEP_OPERATOR_TOKEN: TOKEN } });
    const lost = vi.fn<typeof fetch>(async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); });
    const timedOut = await aeepClearHoldCommand(context, OPTIONS, lost);
    expect(timedOut.problems).toEqual([{ message: 'the gateway at http://127.0.0.1:3000 did not answer in time or the connection broke, so the outcome is unknown: the hold may have been cleared. Check the status before retrying',
      fix: `npm run factory -- aeep clear-hold --job ${HOLD_JOB} --operator <your handle> --reason "<why>"   # safe to repeat: it answers "already settled as cleared-by-operator" (a person cleared the hold) if the clearance was recorded` }]);
    expect((await aeepClearHoldCommand(context, OPTIONS, json(503, { kind: 'unavailable' }))).problems[0]?.message)
      .toBe('the gateway answered 503 (unavailable), so the outcome is unknown: the hold may have been cleared. Check the status before retrying');
    expect((await aeepClearHoldCommand(context, OPTIONS, json(200, { surprise: true }))).problems[0]?.message)
      .toBe('the gateway answered 200, so the outcome is unknown: the hold may have been cleared. Check the status before retrying');
  });

  it('should be reachable as a factory command with the flags', async () => {
    const { result } = await runCli(['aeep', 'clear-hold', '--job', HOLD_JOB, '--operator', 'ops-amy'], {}, makeMockCliContext().cwd);
    expect(result).toMatchObject({ exitCode: 2, problems: [{ message: 'aeep clear-hold needs --job, --operator and --reason' }] });
    const { result: other } = await runCli(['aeep', 'settle'], {}, makeMockCliContext().cwd);
    expect(other).toMatchObject({ exitCode: 2, problems: [{ message: 'unknown aeep command "settle"; use clear-hold' }] });
  });
});

describe('explainOutcome', () => {
  it('should keep each code and put its plain meaning beside it', () => {
    expect(explainOutcome('landed-after-settlement')).toBe('landed-after-settlement (a pull request was seen on the key after it was settled or cleared, so the hold stands again until a person clears it)');
    expect(explainOutcome('cleared-by-operator')).toBe('cleared-by-operator (a person cleared the hold, so AEEP may reassign)');
  });

  it('should print an unknown code as it is, cut to 80 characters', () => {
    expect(explainOutcome('x'.repeat(100))).toBe('x'.repeat(80));
  });
});
