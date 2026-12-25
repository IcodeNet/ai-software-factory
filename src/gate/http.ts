import express, { type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { secretsMatch } from '../lib/secret-compare';
import type { Logger } from '../logging/logger';
import { GateRefusedError, type Approver, type BatchReject, type Gate, type GateDecision } from '../ports/gate';
import { redactGateText } from './redact';
import { GATE_ID_PATTERN } from './sqlite-gate-store';
import { GATE_APPROVER_ROLE, GateNotFoundError, type GateStore } from './types';

export interface GateRouterOptions {
  store: GateStore;
  /** Unset means no routes at all: the router answers nothing, so nothing can be approved. */
  approveToken: string | undefined;
  logger: Logger;
  /** Called once a gate is confirmed, for example to resume the paused run. Errors are logged, never returned. */
  onConfirmed?: (gate: Gate) => Promise<void>;
  /** Called once a decision leaves a gate `rejected`, for example to end the paused run's waiting mark. Errors are logged, never returned. */
  onRejected?: (gate: Gate) => Promise<void>;
  /**
   * Runs before a gate is confirmed over HTTP and may throw GateRefusedError to stop it. A workflow uses it to
   * demand an extra answer, such as the ticket count the person was shown.
   */
  beforeConfirm?: (gateId: string, req: Request, approver: Approver) => Promise<void>;
  bodyLimit?: string;
}

/** The person's handle travels in a header next to the shared token. No `@`, so an email address cannot land in the audit log. */
export const APPROVER_HEADER = 'x-gate-approver';
const APPROVER_ID = /^[A-Za-z0-9._-]{1,64}$/;

const reasonSchema = z.string().max(2_000);
const decisionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approve'), itemId: z.string().min(1).max(200), reason: reasonSchema.optional() }),
  z.object({ kind: z.literal('edit'), itemId: z.string().min(1).max(200), payload: z.unknown(), reason: reasonSchema }),
  z.object({ kind: z.literal('reject'), itemId: z.string().min(1).max(200), reason: reasonSchema }),
  z.object({ kind: z.literal('add'), payload: z.unknown(), reason: reasonSchema }),
  z.object({ kind: z.literal('batch_reject'), itemIds: z.array(z.string().min(1).max(200)).min(1).max(200), reason: reasonSchema }),
]);
const approveAllSchema = z.object({ reason: reasonSchema.optional() });
const rejectAllSchema = z.object({ reason: reasonSchema.min(1) });

function bearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return undefined;
  return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
}

/**
 * With one shared token the handle is asserted by whoever holds the token, not proven. That is the documented
 * default; a deployment with an identity provider replaces this function.
 */
function approverFrom(req: Request): Approver | undefined {
  const handle = req.headers[APPROVER_HEADER];
  if (typeof handle !== 'string' || !APPROVER_ID.test(handle.trim())) return undefined;
  return { id: handle.trim(), displayName: handle.trim(), roles: [GATE_APPROVER_ROLE] };
}

function errorStatus(error: unknown): number {
  if (error instanceof GateNotFoundError) return 404;
  if (error instanceof GateRefusedError) return 409;
  return 500;
}

/**
 * Small review API over the gate store. Every route needs `Authorization: Bearer <GATE_APPROVE_TOKEN>`; writes also
 * need the approver header. The parent mounts it only when the token is set, and it mounts nothing otherwise.
 */
export function createGateRouter(options: GateRouterOptions): express.Router {
  const router = express.Router();
  const expectedToken = options.approveToken;
  if (expectedToken === undefined) return router;
  const { store, logger } = options;

  router.use('/gates', (req, res, next) => {
    const token = bearerToken(req);
    if (token === undefined || !secretsMatch(token, expectedToken)) {
      res.status(401).json({ error: 'invalid or missing gate token' });
      return;
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  router.use('/gates', express.json({ limit: options.bodyLimit ?? '64kb' }));

  router.param('id', (req, res, next, id: string) => {
    if (!GATE_ID_PATTERN.test(id)) {
      res.status(400).json({ error: 'gate id is invalid' });
      return;
    }
    next();
  });

  const notifyConfirmed = (gate: Gate): void => {
    if (gate.state !== 'confirmed' || !options.onConfirmed) return;
    options.onConfirmed(gate).catch((error: unknown) => {
      logger.warn({ gateId: gate.id, reason: redactGateText(error instanceof Error ? error.message : 'unknown') }, 'resume after gate confirmation failed');
    });
  };

  const notifyRejected = (gate: Gate): void => {
    if (gate.state !== 'rejected' || !options.onRejected) return;
    options.onRejected(gate).catch((error: unknown) => {
      logger.warn({ gateId: gate.id, reason: redactGateText(error instanceof Error ? error.message : 'unknown') }, 'handling a gate rejection failed');
    });
  };

  const write = (handler: (req: Request, approver: Approver) => Promise<Gate>) => async (req: Request, res: Response, next: NextFunction) => {
    const approver = approverFrom(req);
    if (!approver) {
      res.status(400).json({ error: `${APPROVER_HEADER} header must be a plain handle` });
      return;
    }
    try {
      const gate = await handler(req, approver);
      logger.info({ gateId: gate.id, state: gate.state, approver: approver.id }, 'gate decision recorded');
      notifyConfirmed(gate);
      notifyRejected(gate);
      res.json(gate);
    } catch (error) {
      if (error instanceof z.ZodError) {
        res.status(400).json({ error: 'request body is invalid', issues: error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`) });
        return;
      }
      const status = errorStatus(error);
      if (status === 500) {
        next(error);
        return;
      }
      res.status(status).json({ error: error instanceof Error ? error.message : 'refused' });
    }
  };

  router.get('/gates', async (_req, res, next) => {
    try {
      res.json({ gates: await store.listPending() });
    } catch (error) {
      next(error);
    }
  });

  router.get('/gates/:id', async (req, res, next) => {
    try {
      const gate = await store.get(String(req.params.id));
      if (!gate) {
        res.status(404).json({ error: 'gate not found' });
        return;
      }
      res.json(gate);
    } catch (error) {
      next(error);
    }
  });

  router.get('/gates/:id/audit', async (req, res, next) => {
    try {
      res.json({ entries: await store.audit(String(req.params.id)) });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    '/gates/:id/decisions',
    write(async (req, approver) => store.decide(String(req.params.id), approver, decisionSchema.parse(req.body) as GateDecision | BatchReject)),
  );

  router.post(
    '/gates/:id/confirm',
    write(async (req, approver) => {
      const gateId = String(req.params.id);
      await options.beforeConfirm?.(gateId, req, approver);
      return store.confirm(gateId, approver);
    }),
  );

  /** One-click yes: approves every item still undecided, then confirms. Each step still writes its own audit entry. */
  router.post(
    '/gates/:id/approve',
    write(async (req, approver) => {
      const { reason } = approveAllSchema.parse(req.body ?? {});
      const gateId = String(req.params.id);
      await options.beforeConfirm?.(gateId, req, approver);
      await approveUndecided(store, gateId, approver, reason);
      return store.confirm(gateId, approver);
    }),
  );

  router.post(
    '/gates/:id/reject',
    write(async (req, approver) => {
      const { reason } = rejectAllSchema.parse(req.body ?? {});
      const gateId = String(req.params.id);
      const gate = await store.get(gateId);
      if (!gate) throw new GateNotFoundError(gateId);
      return store.decide(gateId, approver, { kind: 'batch_reject', itemIds: gate.items.map((item) => item.id), reason });
    }),
  );

  return router;
}

/** Items already decided keep their decision; audit entries show which ones this call approved. */
async function approveUndecided(store: GateStore, gateId: string, approver: Approver, reason: string | undefined): Promise<void> {
  const decided = new Set((await store.audit(gateId)).map((entry) => entry.itemId));
  const gate = await store.get(gateId);
  if (!gate) throw new GateNotFoundError(gateId);
  for (const item of gate.items) {
    if (!decided.has(item.id)) await store.decide(gateId, approver, { kind: 'approve', itemId: item.id, reason });
  }
}
