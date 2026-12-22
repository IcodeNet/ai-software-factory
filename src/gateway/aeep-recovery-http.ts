import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { secretsMatch } from '../lib/secret-compare';
import type { AeepClearHoldResult, AeepSettlementCore } from './aeep-settlement';

/** The header that names the operator. With one shared token the handle is asserted by whoever holds the token, not
 * proven, the same documented default as a gate approver (ADR 0032); a deployment with an identity provider replaces it. */
export const AEEP_OPERATOR_HEADER = 'x-aeep-operator';
const OPERATOR_ID = /^[A-Za-z0-9._-]{1,64}$/;
/** The same pattern the command checks, so a caller who has not authenticated cannot put arbitrary path text in the log. */
const JOB_ID = /^[A-Za-z0-9._:-]{1,256}$/;
const MIN_TOKEN_CHARS = 16;
const bodySchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });

export interface AeepRecoveryRouterOptions {
  /** `AEEP_OPERATOR_TOKEN`. Unset or shorter than 16 characters means the router answers nothing, so nothing can be cleared. */
  operatorToken: string | undefined;
  settlement: Pick<AeepSettlementCore, 'clearHold'>;
  /** Who, when and which job are logged here; the reason is stored in the ledger, never logged, because it is request text. */
  logger: { info(fields: Record<string, unknown>, message: string): void; warn(fields: Record<string, unknown>, message: string): void };
  nowMs?: () => number;
}

const status: Record<AeepClearHoldResult['kind'], number> = { cleared: 200, 'already-settled': 200, refused: 409, invalid: 400, unavailable: 503 };

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || header.length > 1024) return undefined;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
}

/**
 * The operator recovery route for an AEEP reassignment hold (issue #105): `POST /aeep/v1/operator/holds/:jobId/clear`
 * with `Authorization: Bearer <AEEP_OPERATOR_TOKEN>`, the operator's handle in `x-aeep-operator` and `{"reason": "..."}`.
 * Every check fails closed: no token configured, a missing or wrong token, a missing handle or a bad body change nothing.
 * Not mounted yet: it is to be mounted beside the inbound route, behind `AEEP_PR_GATEWAY_ENABLED`.
 */
export function createAeepRecoveryRouter(options: AeepRecoveryRouterOptions): express.Router {
  const router = express.Router();
  const expected = options.operatorToken;
  if (typeof expected !== 'string' || expected.length < MIN_TOKEN_CHARS) return router;
  const nowMs = options.nowMs ?? (() => Date.now());
  router.use('/aeep/v1/operator', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.post('/aeep/v1/operator/holds/:jobId/clear',
    (req: Request, res: Response, next: NextFunction) => {
      // Checked before the body is read, so an unauthenticated caller cannot make the gateway parse anything.
      const presented = bearerToken(req);
      if (presented === undefined || !secretsMatch(presented, expected)) {
        const jobId = String(req.params.jobId);
        options.logger.warn(JOB_ID.test(jobId) ? { jobId } : { jobIdMalformed: true }, 'AEEP hold clearance refused: missing or wrong operator token');
        res.status(401).json({ kind: 'unauthenticated' });
        return;
      }
      next();
    },
    express.json({ limit: '4kb', strict: true }),
    (req: Request, res: Response) => {
      const jobId = String(req.params.jobId);
      const handle = req.headers[AEEP_OPERATOR_HEADER];
      const operator = typeof handle === 'string' ? handle.trim() : '';
      if (!OPERATOR_ID.test(operator)) { res.status(400).json({ kind: 'invalid', field: AEEP_OPERATOR_HEADER }); return; }
      const body = bodySchema.safeParse(req.body);
      if (!body.success) { res.status(400).json({ kind: 'invalid', field: 'reason' }); return; }
      const result = options.settlement.clearHold(jobId, operator, body.data.reason);
      const at = nowMs();
      if (result.kind === 'cleared') options.logger.info({ jobId, operator, at, dispatchKey: result.dispatchKey }, 'AEEP reassignment hold cleared by an operator; the reason is in the ledger');
      else options.logger.warn({ jobId, operator, at, outcome: result.kind, ...('reason' in result ? { refusal: result.reason } : {}) }, 'AEEP hold clearance did not clear anything');
      res.status(result.kind === 'refused' && result.reason === 'unknown-job' ? 404 : status[result.kind]).json(result);
    });
  router.use('/aeep/v1/operator', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) { next(err); return; }
    // Never echo a parser error, which may hold request text.
    const code = typeof err === 'object' && err !== null && 'status' in err ? err.status : undefined;
    res.status(code === 413 ? 413 : code === 400 || code === 415 ? 400 : 503).json({ kind: code === 413 || code === 400 || code === 415 ? 'invalid' : 'unavailable' });
  });
  return router;
}
