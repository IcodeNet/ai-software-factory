import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AeepGrantIntakeCore, AeepGrantResponse } from './aeep-grant-intake';
import type { AeepRevocationCore, AeepRevocationResponse } from './aeep-pr-gateway';
import { bearerCredential } from './aeep-receipt-http';
import type { ControllerIdentityVerifier } from './aeep-trusted-authority';

/**
 * The authenticated inbound route that carries AEEP's revocations and lease grants to their cores (ADR 0139 Decision 3,
 * "Fence"; issue #105). It is built like the receipt router: one bearer credential checked by the machine identity
 * verifier, a deadline on the whole request, `no-store` answers and parser errors that never echo the body. The
 * composition mounts it only when `AEEP_PR_GATEWAY_ENABLED` is on and every piece is present.
 */

export const AEEP_INBOUND_BASE_PATH = '/aeep/v1/gateway';

/** The largest body accepted (8 KiB). The signature field has no length cap of its own, so this bounds what is parsed. */
export const AEEP_INBOUND_BODY_LIMIT_BYTES = 8 * 1024;

type Reply = AeepRevocationResponse | AeepGrantResponse;
const unavailable = { status: 'unavailable' } as const;
const unauthenticated = { status: 'rejected', reason: 'unauthenticated' } as const;
const invalid = { status: 'rejected', reason: 'invalid' } as const;

// Exact keys only, so a caller cannot slip in a field such as an identity claim. The cores apply the value bounds.
const revocationBody = z.object({ taskId: z.string(), fence: z.number(), nonce: z.string(), issuedAtMs: z.number(), signature: z.string() }).strict();
const grantBody = z.object({ taskId: z.string(), fence: z.number(), issuedAtMs: z.number(), signature: z.string() }).strict();

function httpStatus(reply: Reply): number {
  if (reply.status === 'acknowledged' || reply.status === 'recorded') return 200;
  if (reply.status === 'refused') return 409;
  if (reply.status === 'rejected') return reply.reason === 'invalid' ? 400 : reply.reason === 'unauthenticated' ? 401 : 422;
  return 503;
}

export interface AeepInboundRouterDeps {
  revocations: Pick<AeepRevocationCore, 'revoke'>;
  grants: Pick<AeepGrantIntakeCore, 'observe'>;
  /** The sender check on the transport credential. Only an answer of exactly `true` lets the message through. */
  authenticate: (credential: string, signal: AbortSignal) => Promise<boolean>;
  timeoutMs?: number;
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
  const timeoutMs = deps.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000) throw new Error('Invalid inbound timeout');
  const inner = express.Router();
  inner.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  // A request with no usable credential is refused before its body is read.
  const requireBearer = (req: Request, res: Response, next: NextFunction): void => {
    if (bearerCredential(req) === undefined) { res.status(401).json(unauthenticated); return; }
    next();
  };
  const json = express.json({ limit: AEEP_INBOUND_BODY_LIMIT_BYTES, strict: true, inflate: false });

  function handle(run: (body: unknown) => Promise<Reply>) {
    return async (req: Request, res: Response): Promise<void> => {
      const token = bearerCredential(req);
      if (token === undefined) { res.status(401).json(unauthenticated); return; }
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
      if (res.destroyed || req.aborted) { controller.abort(); res.removeListener('close', close); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const deadline = new Promise<Reply>((resolve) => {
          onAbort = () => resolve(unavailable);
          controller.signal.addEventListener('abort', onAbort, { once: true });
          if (controller.signal.aborted) onAbort();
          timer = setTimeout(close, timeoutMs);
        });
        const work = (async (): Promise<Reply> => {
          let allowed = false;
          try { allowed = await deps.authenticate(token, controller.signal) === true; } catch { allowed = false; }
          // A sender check that outlived the deadline must not let the message reach the core afterwards.
          if (controller.signal.aborted) return unavailable;
          if (!allowed) return unauthenticated;
          // A core that throws, a broken clock included, is "unavailable": never an acknowledgement or a record.
          try { return await run(req.body); } catch { return unavailable; }
        })();
        const result = await Promise.race([work, deadline]);
        if (!res.destroyed && !res.headersSent) res.status(httpStatus(result)).json(result);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
        res.removeListener('close', close);
        controller.abort();
      }
    };
  }

  inner.post('/revocations', requireBearer, json, handle(async (body) => {
    const parsed = revocationBody.safeParse(body);
    return parsed.success ? deps.revocations.revoke(parsed.data) : invalid;
  }));
  inner.post('/grants', requireBearer, json, handle(async (body) => {
    const parsed = grantBody.safeParse(body);
    return parsed.success ? deps.grants.observe(parsed.data) : invalid;
  }));
  inner.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) { next(err); return; }
    // Never return parser errors, which may contain request-body content.
    const code = typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;
    if (code === 413 || code === 400 || code === 415) res.status(code).json(invalid);
    else res.status(503).json(unavailable);
  });
  const router = express.Router();
  router.use(AEEP_INBOUND_BASE_PATH, inner);
  return router;
}
