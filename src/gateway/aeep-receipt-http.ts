import express, { type Request, type Response, type NextFunction } from 'express';
import type { AeepReceiptReceiver, ReserveResult, ReadResult } from './aeep-receipt';

type Reply = ReserveResult | ReadResult | { kind: 'unauthenticated' };
export interface AeepReceiptRouterDeps<Proof> {
  receiver: Pick<AeepReceiptReceiver<Proof>, 'reserve' | 'read'>;
  /** Verify a transport bearer credential using the approved machine identity provider.
   * Return undefined for invalid credentials. No request-body identity is passed.
   */
  authenticate: (credential: string, signal: AbortSignal) => Promise<Proof | undefined>;
  timeoutMs?: number;
}
const status: Record<Reply['kind'], number> = {
  reserved: 201, existing: 200, observed: 200, conflict: 409, denied: 403,
  invalid: 400, unavailable: 503, 'not-found': 404, unauthenticated: 401,
};
/** The one bearer credential on a request, or undefined when it is missing, repeated, too long or malformed. */
export function bearerCredential(req: Request): string | undefined {
  const values = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i]?.toLowerCase() === 'authorization');
  if (values.length !== 1) return undefined;
  const raw = req.get('authorization');
  if (!raw || raw.length > 8192) return undefined;
  return /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(raw)?.[1];
}

/** Explicit, unmounted router for inert receipt operations only.
 * The embedding server must configure HTTP receive/request timeouts, TLS and
 * the independently reviewed machine verifier/authority. No default mount.
 */
export function createAeepReceiptRouter<Proof>(deps: AeepReceiptRouterDeps<Proof>): express.Router {
  const timeoutMs = deps.timeoutMs ?? 5000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30000) throw new Error('Invalid receipt authority timeout');
  const router = express.Router();
  router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  function attempt(operation: (proof: Proof, req: Request, signal: AbortSignal) => Promise<Reply>) {
    return async (req: Request, res: Response): Promise<void> => {
      const token = bearerCredential(req);
      if (token === undefined) { res.status(401).json({ kind: 'unauthenticated' }); return; }
      const controller = new AbortController();
      const close = () => controller.abort();
      res.once('close', close);
      // A response can already have closed before the listener was attached.
      if (res.destroyed || req.aborted) { controller.abort(); res.removeListener('close', close); return; }
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        const deadline = new Promise<Reply>((resolve) => {
          onAbort = () => resolve({ kind: 'unavailable' });
          controller.signal.addEventListener('abort', onAbort, { once: true });
          if (controller.signal.aborted) onAbort();
          timer = setTimeout(close, timeoutMs);
        });
        const work = (async (): Promise<Reply> => {
          try {
            const proof = await deps.authenticate(token, controller.signal);
            if (controller.signal.aborted) return { kind: 'unavailable' };
            if (proof === undefined) return { kind: 'unauthenticated' };
            return await operation(proof, req, controller.signal);
          } catch { return { kind: 'unavailable' }; }
        })();
        const result = await Promise.race([work, deadline]);
        if (!res.destroyed && !res.headersSent) res.status(status[result.kind]).json(result);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
        if (onAbort) controller.signal.removeEventListener('abort', onAbort);
        res.removeListener('close', close);
        controller.abort();
      }
    };
  }
  router.post('/reserve', express.json({ limit: '256kb', strict: true, inflate: false }),
    attempt((proof, req, signal) => deps.receiver.reserve(proof, req.body, signal)));
  router.get('/lookup/:key', attempt((proof, req, signal) => deps.receiver.read(proof, 'lookup', req.params.key, signal)));
  router.get('/status/:jobId', attempt((proof, req, signal) => deps.receiver.read(proof, 'status', req.params.jobId, signal)));
  router.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) { next(err); return; }
    // Never return parser errors (which may contain request-body content).
    const code = typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;
    if (code === 413) res.status(413).json({ kind: 'invalid' });
    else if (code === 400 || code === 415) res.status(code).json({ kind: 'invalid' });
    else res.status(503).json({ kind: 'unavailable' });
  });
  return router;
}
