import express, { type NextFunction, type Request, type Response } from 'express';
import { pinoHttp } from 'pino-http';
import { createEventsRouter, type JobListReader, type MetricsSources, type ScanListReader } from '../events/http';
import type { Logger } from '../logging/logger';
import type { RunEventReader } from '../ports/run-event';
import { SourceAuthError, SourcePayloadError, type InboundOutcome, type LabelledWorkEvent, type SourcePort } from '../ports/source';
import type { DeliveryIdStore } from '../ledger/delivery-ids';
import { TokenBucketLimiter } from '../ledger/rate-limit';
import type { TemplateSet } from '../templates/load';
import type { EnqueueResult } from './job-queue';
import type { WorkItem } from '../ports/work-item';
import { checkAgainstTemplate, deliveryIdOf, isAuthentic, parseWorkItem, signedTimestampMs } from './webhook';

export interface AppDeps {
  logger: Logger;
  webhookSecret: string;
  bodyLimit: string;
  isReady: () => boolean;
  /** A promise only when the plan stage looks up whether the ticket's plan is in flight (ADR 0130); otherwise the answer is immediate, as before. */
  submit: (item: WorkItem) => EnqueueResult | Promise<EnqueueResult>;
  /** Unset means no template check, as before. */
  templates?: TemplateSet;
  /** Unset means the read-only event routes are not mounted at all. */
  events?: { reader: RunEventReader; readToken: string; jobs?: JobListReader | undefined; scans?: ScanListReader | undefined; queuePausedBy?: () => string | undefined; liveProgress?: () => readonly { runId: string; at: string }[]; metrics?: MetricsSources | undefined; now?: () => Date };
  /** Unset means `POST /sources/:id` is not mounted. Each source checks its own signature. */
  inbound?: {
    sources: ReadonlyMap<string, SourcePort>;
    submit: (event: LabelledWorkEvent) => EnqueueResult;
    /** True when the job ledger already holds this event id inside the delivery-id window; closes the gap between the job row and the receipt. */
    alreadyRecorded?: (eventId: string) => boolean;
  };
  /** Mounted as is; the router itself answers nothing when its token is unset. */
  extraRouters?: express.Router[];
  /** Unset, or every field 0 or unset, keeps both webhook routes exactly as before. */
  intake?: IntakeGuards;
}

export interface IntakeGuards {
  /** Repeats of a delivery id the sender documents are answered 200 `duplicate` without queuing. */
  deliveryIds?: DeliveryIdStore;
  /** Requests per minute per source; 0 is off. */
  rateLimitPerMinute?: number;
  /** Deliveries whose signed send time is older than this are refused with 401; 0 is off. */
  maxAgeSeconds?: number;
  now?: () => number;
}

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

export const WEBHOOK_PATH = '/webhooks/jira-or-ado';

/** The legacy route takes Jira and Azure DevOps; only Jira documents a delivery id, so its header is the one read. */
const LEGACY_DELIVERY_SOURCE = 'jira';
const LEGACY_RATE_KEY = 'jira-or-ado';

/** Runs before the body is read, so a flood costs no parsing. Keyed by source, so one noisy sender cannot starve the rest. */
function rateLimit(limiter: TokenBucketLimiter | undefined, keyOf: (req: Request) => string): express.RequestHandler {
  return (req, res, next) => {
    const decision = limiter?.take(keyOf(req)) ?? { allowed: true as const };
    if (decision.allowed) {
      next();
      return;
    }
    res.set('Retry-After', String(decision.retryAfterSeconds)).status(429).json({ error: 'rate limit exceeded' });
  };
}

function isTooOld(guards: IntakeGuards, signedAtMs: number | undefined): boolean {
  const maxAgeSeconds = guards.maxAgeSeconds ?? 0;
  if (maxAgeSeconds <= 0 || signedAtMs === undefined) return false;
  const now = guards.now ?? Date.now;
  return now() - signedAtMs > maxAgeSeconds * 1000;
}

/** Webhook replies 202 at once; the pipeline can run for many minutes, longer than Jira or ADO wait. */
export function createApp(deps: AppDeps): express.Express {
  const app = express();
  const guards = deps.intake ?? {};
  const perMinute = guards.rateLimitPerMinute ?? 0;
  const limiter = perMinute > 0 ? new TokenBucketLimiter(perMinute, guards.now) : undefined;
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  app.use(
    pinoHttp({
      logger: deps.logger,
      autoLogging: { ignore: (req) => req.url === '/healthz' || req.url === '/readyz' },
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({ id: req.id, method: req.method, url: req.url }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.get('/readyz', (_req, res) => {
    const ready = deps.isReady();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready' });
  });

  app.post(
    WEBHOOK_PATH,
    rateLimit(limiter, () => LEGACY_RATE_KEY),
    express.json({
      limit: deps.bodyLimit,
      verify: (req: RawBodyRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    }),
    (req: RawBodyRequest, res, next) => {
      if (!isAuthentic(req.rawBody, req.headers, deps.webhookSecret)) {
        res.status(401).json({ error: 'invalid or missing signature' });
        return;
      }
      const parsed = parseWorkItem(req.body);
      if (!parsed.ok && parsed.echo) {
        res.status(200).json({ status: 'ignored', reason: parsed.error });
        return;
      }
      if (!parsed.ok) {
        res.status(400).json({ error: parsed.error });
        return;
      }
      const checked = deps.templates ? checkAgainstTemplate(parsed.item, parsed.workItemType, deps.templates) : { ok: true as const, item: parsed.item };
      if (!checked.ok) {
        res.status(400).json({ error: checked.error, missing: checked.missing, unclear: checked.unclear });
        return;
      }
      const deliveryId = guards.deliveryIds ? deliveryIdOf(LEGACY_DELIVERY_SOURCE, req.headers) : undefined;
      const rawBody = req.rawBody ?? Buffer.alloc(0);
      const delivery = deliveryId === undefined ? 'new' : (guards.deliveryIds?.check(LEGACY_DELIVERY_SOURCE, deliveryId, rawBody) ?? 'new');
      if (delivery === 'conflict') {
        res.status(409).json({ status: 'conflict', error: 'this delivery id was already used with a different body' });
        return;
      }
      if (delivery === 'duplicate') {
        res.status(200).json({ status: 'duplicate', ticketId: checked.item.id });
        return;
      }
      const answer = (result: EnqueueResult): void => {
        if (result === 'closed') {
          res.status(503).json({ error: 'shutting down' });
          return;
        }
        if (deliveryId !== undefined) guards.deliveryIds?.remember(LEGACY_DELIVERY_SOURCE, deliveryId, rawBody);
        res.status(202).json({ status: result === 'accepted' ? 'queued' : 'already_queued', ticketId: checked.item.id });
      };
      const result = deps.submit(checked.item);
      if (typeof result === 'string') answer(result);
      else result.then(answer).catch(next);
    },
  );

  const inbound = deps.inbound;
  if (inbound) {
    const sourceKey = (req: Request): string => {
      const id = typeof req.params.id === 'string' ? req.params.id : '';
      return inbound.sources.has(id) ? id : 'unknown';
    };
    app.post('/sources/:id', rateLimit(limiter, sourceKey), express.raw({ type: '*/*', limit: deps.bodyLimit }), async (req, res, next) => {
      const source = inbound.sources.get(sourceKey(req));
      if (!source) {
        res.status(404).json({ error: 'unknown source' });
        return;
      }
      try {
        const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
        const request = { headers: req.headers, rawBody, path: req.path };
        const handshake = await source.handshake?.(request);
        if (handshake !== undefined) {
          res.status(200).json(handshake);
          return;
        }
        const events = await source.handleWebhook(request);
        if (isTooOld(guards, signedTimestampMs(source.id, req.headers))) {
          res.status(401).json({ error: 'delivery is older than WEBHOOK_MAX_AGE_SECONDS' });
          return;
        }
        const deliveryId = guards.deliveryIds ? (source.deliveryId?.(request) ?? deliveryIdOf(source.id, req.headers)) : undefined;
        const delivery = deliveryId === undefined ? 'new' : (guards.deliveryIds?.check(source.id, deliveryId, rawBody) ?? 'new');
        // A chat sender shows this answer to the person, so the source may word it; the run itself is never awaited here.
        const answer = (status: number, outcome: InboundOutcome, body: Record<string, unknown>): void => {
          const shaped = source.reply?.(request, outcome);
          res.status(shaped?.status ?? status).json(shaped?.body ?? body);
        };
        if (delivery === 'conflict') {
          answer(409, { status: 'conflict' }, { status: 'conflict', error: 'this delivery id was already used with a different body' });
          return;
        }
        if (delivery === 'duplicate') {
          answer(200, { status: 'duplicate' }, { status: 'duplicate' });
          return;
        }
        // A body-id source's event id is its message id, so a job row without a receipt (a crash between the two writes) still marks a retry.
        if (deliveryId !== undefined && source.deliveryId !== undefined && events.length > 0 && events.every((event) => inbound.alreadyRecorded?.(event.id) === true)) {
          guards.deliveryIds?.remember(source.id, deliveryId, rawBody);
          answer(200, { status: 'duplicate' }, { status: 'duplicate' });
          return;
        }
        const results = events.map((event) => inbound.submit(event));
        if (results.includes('closed')) {
          answer(503, { status: 'closed' }, { error: 'shutting down' });
          return;
        }
        if (deliveryId !== undefined) guards.deliveryIds?.remember(source.id, deliveryId, rawBody);
        const idsWith = (wanted: EnqueueResult): string[] => events.filter((_event, index) => results[index] === wanted).map((event) => event.id);
        answer(202, { status: 'queued', accepted: idsWith('accepted'), alreadyQueued: idsWith('duplicate') }, { status: 'queued', accepted: results.filter((result) => result === 'accepted').length, ignored: events.length === 0 });
      } catch (error) {
        if (error instanceof SourceAuthError) {
          res.status(401).json({ error: 'invalid or missing signature' });
          return;
        }
        if (error instanceof SourcePayloadError) {
          res.status(400).json({ error: 'payload not accepted', issues: error.issues });
          return;
        }
        next(error);
      }
    });
  }

  for (const router of deps.extraRouters ?? []) app.use(router);

  if (deps.events) app.use(createEventsRouter({ ...deps.events, logger: deps.logger }));

  app.use((_req, res) => {
    res.status(404).json({ error: 'not found' });
  });

  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = errorStatus(error);
    if (status >= 500) req.log.error({ err: error }, 'unhandled error');
    res.status(status).json({ error: status === 413 ? 'payload too large' : status === 400 ? 'malformed JSON body' : 'internal error' });
  });

  return app;
}

function errorStatus(error: unknown): number {
  if (typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number') {
    return error.status >= 400 && error.status < 600 ? error.status : 500;
  }
  return 500;
}
