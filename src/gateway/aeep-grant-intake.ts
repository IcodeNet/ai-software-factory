import { AEEP_REVOCATION_MAX_SKEW_MS, systemGatewayClock, type GatewayClock } from './aeep-pr-gateway';
import { AEEP_MAX_FENCE, type SqliteJobLedger } from '../ledger/job-ledger';

/**
 * Authenticated intake of AEEP's lease grants (ADR 0139 Decision 3, "Fence"). A grant tells the gateway that AEEP has
 * given generation N of a task to a worker. Recording it raises the highest generation the ledger has seen, so the fence
 * check in `startAeepPrEffect`, and the fence read before every later call, refuse any older generation from then on,
 * instead of only once the newer generation's own dispatch starts. It makes no code-host call and holds no credential.
 * The inbound route (`src/gateway/aeep-inbound-http.ts`) carries grants to it, mounted only behind the switch.
 */

/** How far a grant's timestamp may differ from the gateway clock, in either direction (5 minutes). The same design
 * default as revocation, so one clock tolerance covers both inbound AEEP messages. */
export const AEEP_GRANT_MAX_SKEW_MS = AEEP_REVOCATION_MAX_SKEW_MS;

/**
 * A grant message from AEEP. The signature covers every other field (see {@link canonicalGrantBytes}). There is no
 * nonce: the ledger only ever raises the generation, so a replayed grant either records the generation it already
 * holds or is refused as stale or revoked. A replay can never lower the fence or clear a revocation.
 */
export interface AeepGrantMessage {
  taskId: string;
  fence: number;
  issuedAtMs: number;
  signature: string;
}

/** The exact text a signer and the check must both use. The `aeep-grant-v1` tag differs from the revocation tag, so a
 * revocation's signature can never be presented as a grant. */
export function canonicalGrantBytes(message: Omit<AeepGrantMessage, 'signature'>): string {
  return JSON.stringify(['aeep-grant-v1', message.taskId, message.fence, message.issuedAtMs]);
}

/** The authentication check, behind an interface. The real one (owed) uses the receipt host's machine identity, and
 * must compare any secret in constant time (`secretsMatch` in `src/lib/secret-compare.ts`) or use a signature scheme. */
export interface AeepGrantAuthenticator {
  verify(message: AeepGrantMessage): Promise<boolean>;
}

/**
 * `recorded`: the ledger now holds this generation as the highest seen, either newly or already. `refused`: the
 * ledger already holds a higher generation (`stale-grant`) or a revocation that covers this one (`revoked`), and
 * nothing changed. `unavailable` is not a record: AEEP must treat the grant as unseen and send it again.
 */
export type AeepGrantResponse =
  | { status: 'recorded' }
  | { status: 'refused'; reason: 'stale-grant' | 'revoked' }
  | { status: 'rejected'; reason: 'unauthenticated' | 'invalid' | 'stale-message' }
  | { status: 'unavailable' };

export class AeepGrantIntakeCore {
  constructor(
    private readonly ledger: Pick<SqliteJobLedger, 'observeAeepGrant'>,
    private readonly authenticator: AeepGrantAuthenticator,
    private readonly clock: GatewayClock = systemGatewayClock,
  ) {}

  async observe(message: AeepGrantMessage): Promise<AeepGrantResponse> {
    const shaped = typeof message?.taskId === 'string' && message.taskId.trim() !== '' && message.taskId.length <= 128 &&
      message.taskId === message.taskId.trim() && Number.isSafeInteger(message.fence) && message.fence >= 1 &&
      message.fence <= AEEP_MAX_FENCE && Number.isSafeInteger(message.issuedAtMs) && typeof message.signature === 'string';
    if (!shaped) return { status: 'rejected', reason: 'invalid' };
    let authentic = false;
    try { authentic = await this.authenticator.verify(message) === true; } catch { authentic = false; }
    if (!authentic) return { status: 'rejected', reason: 'unauthenticated' };
    // A clock that throws is an outage, not a record, so AEEP sends the grant again.
    let now: number;
    try { now = this.clock.nowMs(); } catch { return { status: 'unavailable' }; }
    // Written as "not within" so a clock reading that is not a number (NaN) fails closed, never open.
    const skewMs = Math.abs(now - message.issuedAtMs);
    if (!(skewMs <= AEEP_GRANT_MAX_SKEW_MS)) return { status: 'rejected', reason: 'stale-message' };
    let status: ReturnType<SqliteJobLedger['observeAeepGrant']>;
    try { status = this.ledger.observeAeepGrant(message.taskId, message.fence); } catch { return { status: 'unavailable' }; }
    if (status === 'ok') return { status: 'recorded' };
    if (status === 'stale') return { status: 'refused', reason: 'stale-grant' };
    if (status === 'revoked') return { status: 'refused', reason: 'revoked' };
    // Positive check: an answer the ledger is not known to give is not a record.
    return { status: 'unavailable' };
  }
}
