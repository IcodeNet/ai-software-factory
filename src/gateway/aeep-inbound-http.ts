import express, { type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'node:http';
import { z } from 'zod';
import type { AeepGrantIntakeCore, AeepGrantResponse } from './aeep-grant-intake';
import type { AeepRevocationCore, AeepRevocationResponse } from './aeep-pr-gateway';
import { bearerCredential } from './aeep-receipt-http';
import type { ControllerIdentityVerifier } from './aeep-trusted-authority';

/**
 * The authenticated inbound route that carries AEEP's revocations and lease grants to their cores (ADR 0139 Decision 3,
 * "Fence"; issue #105). It is built like the receipt router: one bearer credential checked by the machine identity
 * verifier, a deadline, `no-store` answers and parser errors that never echo the body. The order is: credential present,
 * a free slot under the limit on requests running at once, sender check, body read with its size limit and its receive
 * time limit, field check, core. The composition mounts it only when `AEEP_PR_GATEWAY_ENABLED` is on and every piece is
 * present.
 *
 * The request's abort signal goes to the sender check and, through the core, to the message's own signature check, so a
 * check that honours it stops when the deadline passes or the caller hangs up. The deadline does not cover the time before
 * the handler runs (slow headers): {@link limitAeepInboundServerTimes} sets the embedding server's HTTP receive and
 * request timeouts for that.
 */

export const AEEP_INBOUND_BASE_PATH = '/aeep/v1/gateway';

/** The largest body accepted: 8 KiB (8,192 bytes). The signature field has no length cap of its own, so this bounds what is parsed. */
export const AEEP_INBOUND_BODY_LIMIT_BYTES = 8 * 1024;

/** The whole-request deadline, from the handler starting to the answer: 5 seconds. A design default, not an owner decision. */
export const AEEP_INBOUND_TIMEOUT_MS = 5000;

/** How long the body may take to arrive once the sender check has passed: 2 seconds (never more than the deadline). An
 * AEEP message is under 8 KiB, so a body slower than this is a stalled or deliberately slow sender. A design default. */
export const AEEP_INBOUND_RECEIVE_TIMEOUT_MS = 2000;

/** How many requests the route handles at once: 8. AEEP sends one message at a time per task, so 8 leaves room for
 * retries and a few tasks together while bounding the work a flood can start. The receipt host caps itself the same way
 * (`maxPendingOperations`, 1 to 64). A design default, not an owner decision. */
export const AEEP_INBOUND_MAX_IN_FLIGHT = 8;

/** The seconds a caller refused for being over the limit is told to wait (`Retry-After`). */
export const AEEP_INBOUND_RETRY_AFTER_SECONDS = 1;

type Reply = AeepRevocationResponse | AeepGrantResponse;
const unavailable = { status: 'unavailable' } as const;
const unauthenticated = { status: 'rejected', reason: 'unauthenticated' } as const;
const invalid = { status: 'rejected', reason: 'invalid' } as const;

// Exact keys only, so a caller cannot slip in a field such as an identity claim. The cores apply the value bounds.
const revocationBody = z.object({ taskId: z.string(), fence: z.number(), nonce: z.string(), issuedAtMs: z.number(), signature: z.string() }).strict();
const grantBody = z.object({ taskId: z.string(), fence: z.number(), issuedAtMs: z.number(), signature: z.string() }).strict();

/** The HTTP status and the body sent; the status follows the reply, except for a body the parser refused. */
type Answer = { code: number; reply: Reply };
const answer = (reply: Reply): Answer => ({ code: httpStatus(reply), reply });

function httpStatus(reply: Reply): number {
  if (reply.status === 'acknowledged' || reply.status === 'recorded') return 200;
  if (reply.status === 'refused') return 409;
  if (reply.status === 'rejected') return reply.reason === 'invalid' ? 400 : reply.reason === 'unauthenticated' ? 401 : 422;
  return 503;
}

export interface AeepInboundRouterDeps {
  /** Each core is given the request's abort signal and passes it to its signature check. */
  revocations: Pick<AeepRevocationCore, 'revoke'>;
  grants: Pick<AeepGrantIntakeCore, 'observe'>;
  /** The sender check on the transport credential. Only an answer of exactly `true` lets the message through. */
  authenticate: (credential: string, signal: AbortSignal) => Promise<boolean>;
  /** The whole-request deadline, 1 to 30,000 milliseconds. Default {@link AEEP_INBOUND_TIMEOUT_MS}. */
  timeoutMs?: number;
  /** The body receive limit, 1 millisecond up to the deadline. Default {@link AEEP_INBOUND_RECEIVE_TIMEOUT_MS}, or the deadline if shorter. */
  receiveTimeoutMs?: number;
  /** Requests handled at once, 1 to 64. Default {@link AEEP_INBOUND_MAX_IN_FLIGHT}. */
  maxInFlight?: number;
}

/**
 * The offline sender check, on the receipt host's machine identity pattern: the verifier (for example
 * `PinnedControllerVerifier`, which compares digests with `secretsMatch`) must accept the credential, the identity must
 * be the configured AEEP sender and must not have expired by the clock. The real identity provider is owed.
 */
export function machineSenderCheck(verifier: ControllerIdentityVerifier, senderSubject: string, nowMs: () => number = Date.now) {
  return async (credential: string, signal: AbortSignal): Promise<boolean> => {
    try {
      const identity = await verifier.verify(credential, signal);
      if (signal.aborted || identity === undefined || identity.subject !== senderSubject || !Number.isSafeInteger(identity.expiresAt)) return false;
      const now = nowMs();
      return Number.isSafeInteger(now) && now < identity.expiresAt;
    } catch { return false; }
  };
}

export function createAeepInboundRouter(deps: AeepInboundRouterDeps): express.Router {
  const timeoutMs = deps.timeoutMs ?? AEEP_INBOUND_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid inbound timeout');
  const receiveTimeoutMs = deps.receiveTimeoutMs ?? Math.min(AEEP_INBOUND_RECEIVE_TIMEOUT_MS, timeoutMs);
  if (!Number.isSafeInteger(receiveTimeoutMs) || receiveTimeoutMs < 1 || receiveTimeoutMs > timeoutMs) throw new Error('Invalid inbound receive timeout');
  const maxInFlight = deps.maxInFlight ?? AEEP_INBOUND_MAX_IN_FLIGHT;
  if (!Number.isSafeInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 64) throw new Error('Invalid inbound limit on requests at once');
  /** Requests whose checks are still running. As on the receipt host, a slot is freed only when the work itself settles,
   * not when the deadline answers, so a check that ignores the abort signal keeps its slot until it ends: a dependency
   * that never ends can fill every slot, and then the route refuses everything (fails closed) rather than piling up work. */
  let inFlight = 0;
  const inner = express.Router();
  inner.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  const json = express.json({ limit: AEEP_INBOUND_BODY_LIMIT_BYTES, strict: true, inflate: false });
  /** Reads the body only when called, so nothing is parsed for a caller the sender check has not let through. A body
   * that has not arrived within the receive limit is "unavailable" (`late`), so it never reaches the core. */
  const readBody = (req: Request, res: Response): Promise<{ ok: true; body: unknown } | { ok: false; code: number; late?: true }> =>
    new Promise((resolve) => {
      const late = setTimeout(() => resolve({ ok: false, code: 503, late: true }), receiveTimeoutMs);
      json(req, res, (err?: unknown) => {
        clearTimeout(late);
        if (err === undefined || err === null) { resolve({ ok: true, body: req.body }); return; }
        // Never return parser errors, which may contain request-body content.
        const code = typeof err === 'object' && 'status' in err ? err.status : undefined;
        resolve({ ok: false, code: code === 413 || code === 400 || code === 415 ? code : 503 });
      });
    });

  function handle(run: (body: unknown, signal: AbortSignal) => Promise<Reply>) {
    return async (req: Request, res: Response): Promise<void> => {
      // A request with no usable credential is refused before its body is read.
      const token = bearerCredential(req);
      if (token === undefined) { res.status(401).json(unauthenticated); return; }
      // Over the limit: answered at once, before any check runs or the body is read. AEEP treats this as unseen and sends again.
      if (inFlight >= maxInFlight) {
        res.set('Retry-After', String(AEEP_INBOUND_RETRY_AFTER_SECONDS)).status(503).json(unavailable);
        return;
      }
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
      if (res.destroyed || req.aborted) { controller.abort(); res.removeListener('close', close); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      let closeConnection = false;
      /** True while the body is still being read. If the deadline answers then (it wins when the receive limit equals
       * it, because its timer started first), the rest of the body is still owed, so the connection is closed too. */
      let readingBody = false;
      try {
        const deadline = new Promise<Answer>((resolve) => {
          onAbort = () => resolve(answer(unavailable));
          controller.signal.addEventListener('abort', onAbort, { once: true });
          if (controller.signal.aborted) onAbort();
          timer = setTimeout(close, timeoutMs);
        });
        // Order: sender check, then the body read with its size and time limits, then the field check and the core (inside `run`).
        inFlight += 1;
        const work = (async (): Promise<Answer> => {
          try {
            let allowed = false;
            try { allowed = await deps.authenticate(token, controller.signal) === true; } catch { allowed = false; }
            // A sender check that outlived the deadline must not let the message reach the core afterwards.
            if (controller.signal.aborted) return answer(unavailable);
            if (!allowed) return answer(unauthenticated);
            readingBody = true;
            const read = await readBody(req, res);
            readingBody = false;
            if (controller.signal.aborted) return answer(unavailable);
            if (!read.ok) {
              // A stalled body: close the connection after answering, so the rest of it is not waited for.
              if (read.late) closeConnection = true;
              return { code: read.code, reply: read.code === 503 ? unavailable : invalid };
            }
            // A core that throws, a broken clock included, is "unavailable": never an acknowledgement or a record.
            try { return answer(await run(read.body, controller.signal)); } catch { return answer(unavailable); }
          } finally { inFlight -= 1; }
        })();
        const result = await Promise.race([work, deadline]);
        if (!res.destroyed && !res.headersSent) {
          if (closeConnection || readingBody) res.set('Connection', 'close');
          res.status(result.code).json(result.reply);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
        res.removeListener('close', close);
        controller.abort();
      }
    };
  }

  inner.post('/revocations', handle(async (body, signal) => {
    const parsed = revocationBody.safeParse(body);
    return parsed.success ? deps.revocations.revoke(parsed.data, signal) : invalid;
  }));
  inner.post('/grants', handle(async (body, signal) => {
    const parsed = grantBody.safeParse(body);
    return parsed.success ? deps.grants.observe(parsed.data, signal) : invalid;
  }));
  inner.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) { next(err); return; }
    res.status(503).json(unavailable);
  });
  const router = express.Router();
  router.use(AEEP_INBOUND_BASE_PATH, inner);
  return router;
}

/** The embedding server's limit on receiving a request's headers: 10 seconds. A design default, not an owner decision. */
export const AEEP_INBOUND_SERVER_HEADERS_TIMEOUT_MS = 10_000;
/** The embedding server's limit on receiving a whole request, headers and body: 30 seconds. A design default. */
export const AEEP_INBOUND_SERVER_REQUEST_TIMEOUT_MS = 30_000;

/**
 * Sets the HTTP receive and request timeouts on the server that mounts the inbound route, because the route's own deadline
 * starts only once its handler runs: a caller that sends its headers slowly is held by the server, not the route. Node.js
 * answers such a request itself with 408 Request Timeout and closes the connection, so it never reaches the route (fails
 * closed). The limits cover the whole listener, so a limit already lower is kept, never raised. Node.js checks them on its
 * connection sweep (`connectionsCheckingInterval`, 30 seconds by default), so a slow caller can be cut off up to that much
 * later than the limit. The defaults are also the most it accepts: limits above 10 seconds for the headers or 30 seconds
 * for the whole request (the route's own longest deadline is 30 seconds too) are refused with an error when it is called,
 * never clamped, so a caller in code cannot in effect switch the limits off with a huge value.
 */
export function limitAeepInboundServerTimes(server: Pick<Server, 'headersTimeout' | 'requestTimeout'>,
  limits: { headersTimeoutMs: number; requestTimeoutMs: number } = { headersTimeoutMs: AEEP_INBOUND_SERVER_HEADERS_TIMEOUT_MS, requestTimeoutMs: AEEP_INBOUND_SERVER_REQUEST_TIMEOUT_MS }): void {
  const { headersTimeoutMs, requestTimeoutMs } = limits;
  if (!Number.isSafeInteger(headersTimeoutMs) || !Number.isSafeInteger(requestTimeoutMs) || headersTimeoutMs < 1 || headersTimeoutMs > requestTimeoutMs
    || headersTimeoutMs > AEEP_INBOUND_SERVER_HEADERS_TIMEOUT_MS || requestTimeoutMs > AEEP_INBOUND_SERVER_REQUEST_TIMEOUT_MS)
    throw new Error('Invalid inbound server timeouts');
  // Zero (or a value that is not a positive number) means "no limit" to Node.js, so it is replaced, never kept.
  const lower = (current: number, limit: number) => (Number.isFinite(current) && current > 0 && current < limit ? current : limit);
  server.requestTimeout = lower(server.requestTimeout, requestTimeoutMs);
  server.headersTimeout = Math.min(lower(server.headersTimeout, headersTimeoutMs), server.requestTimeout);
}
