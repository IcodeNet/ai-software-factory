import { AeepPrCreation, blockedAeepPrEffectReceiver, type AeepPrEffectAuthority } from './aeep-pr-creation';
import { AeepPrGateway, systemGatewayClock, type AeepEffectPort, type AeepGatewayLedger, type GatewayClock } from './aeep-pr-gateway';
import type { SqliteJobLedger } from '../ledger/job-ledger';

/** What a caller asks for: one attempt to open the pull request for one dispatch. The same answer set in both modes. */
export interface AeepPrAttemptEntry {
  attempt(input: unknown, jobId: string, headSha: string, signal?: AbortSignal): Promise<'blocked' | 'denied' | 'unresolved' | 'conflict' | 'already-bound'>;
}

export interface AeepPrEntryOptions {
  /** `AEEP_PR_GATEWAY_ENABLED`. Off unless a person turns it on. */
  enabled: boolean;
  ledger: AeepGatewayLedger & Pick<SqliteJobLedger, 'reserveAeepPrAttempt' | 'isAeepPrAttemptPending'>;
  authority: AeepPrEffectAuthority;
  /** Built only when the switch is on, so an off switch never touches the provider settings. */
  buildEffect: () => AeepEffectPort;
  /** The clock the gateway stamps the request's start and end with. The composition passes the one the repair job reads, so the
   * 10-minute window is measured on one clock. Defaults to the system clock. */
  clock?: GatewayClock;
}

/** The gateway as the entry point. The ledger it takes has no `reserveAeepPrAttempt`: the one-shot marker is written
 * only inside `startAeepPrEffect`, in the same transaction as the fence check. Putting the gateway behind
 * `AeepPrCreation` would not work, because that class reserves the marker first and the gateway would then see an
 * existing attempt and make no call. */
export function gatewayAttemptEntry(gateway: Pick<AeepPrGateway, 'attempt'>): AeepPrAttemptEntry {
  return { attempt: async (input, jobId, headSha, signal) => (await gateway.attempt(input, jobId, headSha, signal)).outcome };
}

/** Off (the default) returns the blocked path, which never calls the provider. On returns the gateway entry. */
export function selectAeepPrEntry(options: AeepPrEntryOptions): AeepPrAttemptEntry {
  if (options.enabled !== true) return new AeepPrCreation(options.ledger, options.authority, blockedAeepPrEffectReceiver);
  const { lookupAeepDispatch, readAeepFence, startAeepPrEffect, endAeepPrEffect } = options.ledger;
  const ledger: AeepGatewayLedger = { lookupAeepDispatch: lookupAeepDispatch.bind(options.ledger), readAeepFence: readAeepFence.bind(options.ledger),
    startAeepPrEffect: startAeepPrEffect.bind(options.ledger), endAeepPrEffect: endAeepPrEffect.bind(options.ledger) };
  return gatewayAttemptEntry(new AeepPrGateway(ledger, options.authority, options.buildEffect(), options.clock ?? systemGatewayClock));
}
