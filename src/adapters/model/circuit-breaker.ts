import { ModelUnavailableError, type ModelPort } from '../../ports/model';

export type CircuitState = 'closed' | 'open' | 'half_open';

export interface CircuitSettings {
  /** Consecutive failures that open the circuit. 0 turns the breaker off. */
  failureThreshold: number;
  cooldownMs: number;
  now?: () => number;
}

/** The slice of the pino logger the breaker uses; transitions carry fields and a message, never payloads. */
export interface CircuitLogger {
  info(fields: Record<string, unknown>, message: string): void;
  warn(fields: Record<string, unknown>, message: string): void;
}

/**
 * In-memory breaker for one provider link. After `failureThreshold` consecutive failures it opens and refuses calls
 * for `cooldownMs`. Then one probe call is let through (half-open): success closes it, failure opens it again.
 * Transitions are logged with the provider label and counts only, never request or response content.
 */
export class CircuitBreaker {
  private state: CircuitState = 'closed';
  private failures = 0;
  private openedAt = 0;
  private probeInFlight = false;
  private readonly now: () => number;

  constructor(
    readonly label: string,
    private readonly settings: CircuitSettings,
    private readonly logger: CircuitLogger,
  ) {
    this.now = settings.now ?? Date.now;
  }

  get current(): CircuitState {
    return this.state;
  }

  /** False while open, and while a half-open probe is already running. */
  tryAcquire(): boolean {
    if (this.state === 'closed') return true;
    if (this.state === 'open') {
      const cooledDown = this.now() - this.openedAt >= this.settings.cooldownMs;
      if (!cooledDown) return false;
      this.transition('half_open');
    }
    if (this.probeInFlight) return false;
    this.probeInFlight = true;
    return true;
  }

  recordSuccess(): void {
    this.probeInFlight = false;
    this.failures = 0;
    if (this.state !== 'closed') this.transition('closed');
  }

  recordFailure(): void {
    this.probeInFlight = false;
    this.failures += 1;
    const probeFailed = this.state === 'half_open';
    const reachedThreshold = this.state === 'closed' && this.failures >= this.settings.failureThreshold;
    if (probeFailed || reachedThreshold) {
      this.openedAt = this.now();
      this.transition('open');
    }
  }

  /** Ends a call that proved nothing about the provider, so a half-open probe can be tried again. */
  release(): void {
    this.probeInFlight = false;
  }

  private transition(to: CircuitState): void {
    const from = this.state;
    this.state = to;
    const fields = { provider: this.label, from, to, consecutiveFailures: this.failures, cooldownSeconds: this.settings.cooldownMs / 1000 };
    if (to === 'closed') this.logger.info(fields, 'circuit breaker closed');
    else this.logger.warn(fields, to === 'open' ? 'circuit breaker opened; provider skipped' : 'circuit breaker half-open; probing provider');
  }
}

export interface BreakerCall<T> {
  call: () => Promise<T>;
  /** Built while the circuit is open; it must be the error the chain falls through on. */
  refuse: () => Error;
  /** Only provider faults count; a bug or a caller's abort leaves the count alone. */
  isProviderFault: (error: unknown) => boolean;
}

export async function throughBreaker<T>(breaker: CircuitBreaker, { call, refuse, isProviderFault }: BreakerCall<T>): Promise<T> {
  if (!breaker.tryAcquire()) throw refuse();
  try {
    const result = await call();
    breaker.recordSuccess();
    return result;
  } catch (error) {
    if (isProviderFault(error)) breaker.recordFailure();
    else breaker.release();
    throw error;
  }
}

/** While open, the link throws ModelUnavailableError at once, so `modelChain` moves to the next link without waiting. */
export function withModelBreaker(port: ModelPort, breaker: CircuitBreaker): ModelPort {
  return {
    id: port.id,
    complete: (prompt, options) =>
      throughBreaker(breaker, {
        call: () => port.complete(prompt, options),
        refuse: () => new ModelUnavailableError(port.id, 'circuit open'),
        isProviderFault: (error) => error instanceof ModelUnavailableError && options.signal?.aborted !== true,
      }),
  };
}
