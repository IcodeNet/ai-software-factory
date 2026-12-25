import type { NextFunction, Request, Response } from 'express';
import express from 'express';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { Server } from 'node:http';
import path from 'node:path';
import { z } from 'zod';
import { listDocs, readDoc, searchDocs } from './docs';
import { buildTicket, SIGNATURE_HEADER } from './ticket-form';
import { gatewayEnv, gatewayLaunch, SERVICE_IDS, ServiceManager, ServiceRefusal, type ServiceId } from './services';
import { configCheck } from '../cli/commands/config-check';
import { configSet, configUnset } from '../cli/commands/config-set';
import { demoCommand } from '../cli/commands/demo';
import { doctorCommand } from '../cli/commands/doctor';
import { settingSources, type ValueSource } from '../cli/commands/config-show';
import { definitionFindings } from '../cli/definition-findings';
import { contextEnv, settingsEnv } from '../cli/env-file';
import type { DefinitionLayer } from '../definition/apply';
import { gatewaySecretFix, secretFix } from '../cli/fixes';
import { listSettings, maskUrlCredentials } from '../cli/settings';
import type { CliContext, CommandResult } from '../cli/types';
import { secretsMatch } from '../lib/secret-compare';
import { parsedUrl, withoutUserinfo } from '../mcp/safe-text';
import { gatewayRequestUrl } from '../lib/gateway-url';
import { RUN_ID_PATTERN } from '../ports/run-event';

export const DEFAULT_UI_PORT = 4317;
export const DEFAULT_GATEWAY_URL = 'http://127.0.0.1:3000';
const DEFAULT_GATEWAY_PORT = '3000';
export const UI_TOKEN_HEADER = 'x-factory-ui-token';
export const LOOPBACK_HOST = '127.0.0.1';
const UPSTREAM_CONNECT_TIMEOUT_MS = 5_000;
const BODY_LIMIT = '4kb';
const TICKET_BODY_LIMIT = '200kb';

/** The size in the message must be the limit of the route that refused, or a too-big ticket is told the wrong number. */
export function bodyErrorMessage(status: number, path: string): string {
  if (status === 413) return `body is larger than ${path === '/api/tickets' ? TICKET_BODY_LIMIT : BODY_LIMIT}`;
  if (status === 400) return 'body is not valid JSON';
  return 'ui server error';
}
const LAST_EVENT_ID = /^\d{1,15}$/;
const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

/** Only the files the bundle step writes; anything else under dist/ui is not served, whatever its name. */
const STATIC_FILES: Record<string, string> = { 'index.html': 'text/html; charset=utf-8', 'app.js': 'text/javascript; charset=utf-8', 'mermaid.js': 'text/javascript; charset=utf-8', 'app.css': 'text/css; charset=utf-8', 'tokens.css': 'text/css; charset=utf-8', 'theme-init.js': 'text/javascript; charset=utf-8', 'flow.css': 'text/css; charset=utf-8', 'logo-mark.png': 'image/png', 'favicon.png': 'image/png' };

export type Command<T = unknown> = (context: CliContext) => CommandResult<T> | Promise<CommandResult<T>>;

/** Commands the routes call; the real ones by default, so a test can swap in a fast or failing one. */
export interface UiCommands {
  doctor: Command;
  demo: Command;
}

export interface UiServerOptions {
  port: number;
  token: string;
  context: CliContext;
  gatewayUrl: string;
  /** Folder the front-end bundle is read from. */
  distDir: string;
  /** Folder of markdown pages the Docs screen reads. Missing means the screen says so. */
  docsDir?: string;
  /** Starts and stops the factory's own programs. Defaults to one that launches the gateway from this checkout. */
  services?: ServiceManager;
  commands?: Partial<UiCommands>;
  fetchImpl?: typeof fetch;
}

export interface SettingView {
  key: string;
  description: string;
  secret: boolean;
  /** Always null for a secret; the server never learns whether a value is right, only whether one exists. */
  value: string | null;
  isSet: boolean;
  default: string | null;
  allowed?: string[];
  range?: string;
  /** 'list' means comma-separated, multi-choice; the picker renders differently from a single-choice enum/boolean. */
  type: string;
  /** Where the value comes from, by the same merge `config show` prints in its FROM column. */
  source: ValueSource;
  /** The console's shell exports this variable, even empty, so saving the settings file cannot change it. Never a value. */
  shellSet: boolean;
}

/** The read-only picture of FACTORY_DEFINITION; it never holds a value, only names, the path and problems. */
export interface DefinitionView {
  path: string;
  valid: boolean;
  name: string | null;
  description: string | null;
  problems: { message: string; fix: string }[];
  keys: string[];
  overridden: { key: string; by: 'shell' | 'file' }[];
  /** The plan stage of ticket-to-pr as the definition switches it on (ADR 0130); null when it is off. */
  plan: { maxAttempts: number; maxRevisions: number; expiryHours: number | null } | null;
}

export interface SettingsView {
  envFile: string;
  groups: { name: string; settings: SettingView[] }[];
  /** Null when FACTORY_DEFINITION is blank. */
  definition: DefinitionView | null;
}

const setBodySchema = z.object({ key: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/), value: z.string().max(4000) }).strict();
const settingKeySchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/);

export function makeToken(): string {
  return randomBytes(32).toString('hex');
}

/** Accepts only a URL the proxy can reach without leaving this machine, so the read token is never sent off-host. */
export function isLoopbackUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
  return isHttp && LOOPBACK_NAMES.includes(url.hostname);
}

function isSecretSet(raw: string | undefined): boolean {
  return raw !== undefined && raw.trim() !== '' && raw.trim() !== 'none';
}

function definitionView(layer: DefinitionLayer, shell: NodeJS.ProcessEnv): DefinitionView | null {
  if (layer.state === 'off') return null;
  if (layer.state === 'invalid') {
    const problems = definitionFindings(layer, shell).problems.map(({ message, fix }) => ({ message, fix }));
    return { path: layer.file, valid: false, name: null, description: null, problems, keys: [], overridden: [], plan: null };
  }
  const overridden = layer.overridden.map((key) => ({ key, by: shell[key] !== undefined ? ('shell' as const) : ('file' as const) }));
  const plan = layer.plan === undefined ? null : { maxAttempts: layer.plan.maxAttempts, maxRevisions: layer.plan.maxRevisions, expiryHours: layer.plan.expiryHours ?? null };
  return { path: layer.file, valid: true, name: layer.name, description: layer.description ?? null, problems: [], keys: layer.keys, overridden, plan };
}

/** The same picture `config show` gives, grouped for the page; a secret contributes only `isSet`. */
export function settingsView(context: CliContext): SettingsView {
  const { layer, sourceFor, shellSets } = settingSources(context);
  const merged = layer.env;
  const groups = new Map<string, SettingView[]>();
  for (const setting of listSettings()) {
    const raw = merged[setting.name];
    const hasValue = raw !== undefined && raw.trim() !== '';
    const view: SettingView = {
      key: setting.name,
      description: setting.description,
      secret: setting.secret,
      value: setting.secret || !hasValue ? null : maskUrlCredentials(raw, setting.name),
      isSet: setting.secret ? isSecretSet(raw) : hasValue,
      default: setting.secret ? null : (setting.default ?? null),
      type: setting.type,
      source: hasValue ? sourceFor(setting.name) : 'default',
      shellSet: shellSets(setting.name),
      ...(setting.allowed === undefined ? {} : { allowed: setting.allowed }),
      ...(setting.range === undefined ? {} : { range: setting.range }),
    };
    const list = groups.get(setting.group) ?? [];
    list.push(view);
    groups.set(setting.group, list);
  }
  return { envFile: context.envFile, groups: [...groups.entries()].map(([name, settings]) => ({ name, settings })), definition: definitionView(layer, context.env) };
}

function expectedHosts(port: number): string[] {
  return [`127.0.0.1:${port}`, `localhost:${port}`];
}

/** Host, token and (for writes) Origin together stop a page on another origin, or a rebound DNS name, from calling the API. */
function requireLocalCaller(port: number, token: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('Cache-Control', 'no-store');
    const host = req.headers.host ?? '';
    if (!expectedHosts(port).includes(host)) {
      res.status(403).json({ error: 'request must be addressed to 127.0.0.1 or localhost' });
      return;
    }
    const presented = req.headers[UI_TOKEN_HEADER];
    if (typeof presented !== 'string' || !secretsMatch(presented, token)) {
      res.status(401).json({ error: 'missing or wrong ui token; open the link the ui command printed' });
      return;
    }
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
    if (isWrite && req.headers.origin !== `http://${host}`) {
      res.status(403).json({ error: 'write requests must come from the ui page itself' });
      return;
    }
    next();
  };
}

function statusFor(result: CommandResult<unknown>): number {
  return result.exitCode === 0 ? 200 : 400;
}

function noUiBundlePage(distDir: string): string {
  return `<!doctype html><meta charset="utf-8"><title>factory ui</title><p>The ui bundle is not built: ${distDir} has no index.html.</p><p>Run <code>npm run build:ui</code>, then reload this page.</p>`;
}

function serveStatic(distDir: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const name = req.path === '/' ? 'index.html' : req.path.slice(1);
    const type = STATIC_FILES[name];
    if (type === undefined) {
      next();
      return;
    }
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    const file = path.join(distDir, name);
    if (!fs.existsSync(file)) {
      if (name === 'index.html') res.status(200).type('text/html; charset=utf-8').send(noUiBundlePage(distDir));
      else res.status(404).type('text/plain').send('not found');
      return;
    }
    res.status(200).type(type).send(fs.readFileSync(file));
  };
}

interface ProxyOptions {
  gatewayUrl: string;
  env: NodeJS.ProcessEnv;
  envFile: string;
  cwd: string;
  fetchImpl: typeof fetch;
}

/**
 * Shell first, then the settings file, the same order every other setting uses. Never echoed anywhere.
 * EVENTS_READ_TOKEN already lives on disk regardless (~/.config/ai-software-factory/events_read_token), so reading
 * it from the git-ignored settings file too adds no new exposure.
 */
function readToken(envFile: string, shell: NodeJS.ProcessEnv): string | undefined {
  const raw = settingsEnv(envFile, shell).EVENTS_READ_TOKEN;
  return isSecretSet(raw) ? raw : undefined;
}

function upstreamHeaders(token: string, lastEventId: string | undefined): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream', ...(lastEventId === undefined ? {} : { 'last-event-id': lastEventId }) };
}

const TOKEN_MISMATCH_FIX = 'the gateway refused the token: the ui and the gateway must hold the SAME EVENTS_READ_TOKEN. Export the gateway\'s value in the shell that starts the ui, then restart the ui';

const GATEWAY_NO_READ_ROUTES = 'the gateway does not serve its read-only routes: EVENTS_READ_TOKEN is not set in the shell that started the gateway';

/** Upstream body text is passed through as JSON when it parses, so the browser sees the gateway's own `{error}` shapes. */
async function relayJson(res: Response, upstream: globalThis.Response): Promise<void> {
  const text = await upstream.text();
  res.status(upstream.status);
  try {
    const body: unknown = JSON.parse(text);
    const gatewayRefusedToken = upstream.status === 401 && typeof body === 'object' && body !== null && !('fix' in body);
    /** The gateway's catch-all 404 body: its read routes are only mounted when it holds EVENTS_READ_TOKEN. A route's own 404 (such as `run not found`) is passed through. */
    const gatewayHasNoReadRoutes = upstream.status === 404 && typeof body === 'object' && body !== null && 'error' in body && body.error === 'not found' && !('fix' in body);
    if (gatewayHasNoReadRoutes) res.json({ error: GATEWAY_NO_READ_ROUTES, fix: gatewaySecretFix('EVENTS_READ_TOKEN') });
    else res.json(gatewayRefusedToken ? { ...body, fix: TOKEN_MISMATCH_FIX } : body);
  } catch {
    res.json({ error: `gateway answered ${upstream.status} with a non-JSON body` });
  }
}

function gatewayUnreachable(res: Response, gatewayUrl: string): void {
  res.status(502).json({ error: `gateway at ${withoutUserinfo(gatewayUrl)} did not answer`, fix: 'npm run factory -- config check   # the gateway will not start until this passes; then: npm run dev   (or set GATEWAY_URL to where it listens)' });
}

function requireUiReadToken(options: ProxyOptions, screen: string): express.RequestHandler {
  return (_req, res, next) => {
    if (readToken(options.envFile, options.env) === undefined) {
      res.status(503).json({ error: `EVENTS_READ_TOKEN is not set in .env or the shell that started the ui, so the ${screen} cannot read the gateway`, fix: secretFix('EVENTS_READ_TOKEN') });
      return;
    }
    next();
  };
}

function monitorRouter(options: ProxyOptions): express.Router {
  const router = express.Router();
  router.use(requireUiReadToken(options, 'monitor'));

  const fetchUpstream = (route: string, req: Request, extraSignal?: AbortSignal): Promise<globalThis.Response> => {
    const token = readToken(options.envFile, options.env) ?? '';
    const lastEventId = req.headers['last-event-id'];
    const signal = extraSignal === undefined ? AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS) : AbortSignal.any([AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS), extraSignal]);
    return options.fetchImpl(gatewayRequestUrl(options.gatewayUrl, route), { headers: upstreamHeaders(token, typeof lastEventId === 'string' ? lastEventId : undefined), signal });
  };

  router.get('/runs', async (req, res) => {
    const limit = typeof req.query.limit === 'string' && /^\d{1,4}$/.test(req.query.limit) ? `?limit=${req.query.limit}` : '';
    try {
      await relayJson(res, await fetchUpstream(`/runs${limit}`, req));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });

  router.get('/jobs', async (req, res) => {
    const params = new URLSearchParams();
    if (typeof req.query.limit === 'string' && /^\d{1,4}$/.test(req.query.limit)) params.set('limit', req.query.limit);
    if (typeof req.query.state === 'string' && /^[a-z]{1,16}$/.test(req.query.state)) params.set('state', req.query.state);
    const query = params.size === 0 ? '' : `?${params.toString()}`;
    try {
      await relayJson(res, await fetchUpstream(`/jobs${query}`, req));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });

  router.get('/scans', async (req, res) => {
    const limit = typeof req.query.limit === 'string' && /^\d{1,4}$/.test(req.query.limit) ? `?limit=${req.query.limit}` : '';
    try {
      await relayJson(res, await fetchUpstream(`/scans${limit}`, req));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });

  router.get('/metrics/summary', async (req, res) => {
    const days = typeof req.query.days === 'string' && /^\d{1,3}$/.test(req.query.days) ? `?days=${req.query.days}` : '';
    try {
      await relayJson(res, await fetchUpstream(`/metrics/summary${days}`, req));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });

  router.get('/inbox', async (req, res) => {
    try {
      await relayJson(res, await fetchUpstream(`/inbox`, req));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });

  router.get('/runs/:id', async (req, res) => {
    if (!RUN_ID_PATTERN.test(req.params.id)) {
      res.status(400).json({ error: 'run id is invalid' });
      return;
    }
    try {
      await relayJson(res, await fetchUpstream(`/runs/${encodeURIComponent(req.params.id)}`, req));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });

  router.get('/events', async (req, res) => {
    const lastEventId = req.headers['last-event-id'];
    if (lastEventId !== undefined && (typeof lastEventId !== 'string' || !LAST_EVENT_ID.test(lastEventId.trim()))) {
      res.status(400).json({ error: 'Last-Event-ID must be a whole number' });
      return;
    }
    /** The connect timeout must not cut a healthy stream, so it only guards the fetch, and the browser closing ends the upstream read. */
    const closed = new AbortController();
    req.on('close', () => closed.abort());
    let upstream: globalThis.Response;
    try {
      upstream = await fetchUpstream(`/events`, req, closed.signal);
    } catch {
      if (!res.headersSent) gatewayUnreachable(res, options.gatewayUrl);
      return;
    }
    if (!upstream.ok || upstream.body === null) {
      await relayJson(res, upstream);
      return;
    }
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    const reader = upstream.body.getReader();
    try {
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) res.write(chunk.value);
    } catch {
      // The browser went away or the gateway closed; either way the stream is over.
    } finally {
      reader.cancel().catch(() => undefined);
      res.end();
    }
  });

  return router;
}

/** The gateway's `/cost/summary` sits behind the read token, so the Cost screen sends it the same way the Monitor does. */
function costProxyRouter(options: ProxyOptions): express.Router {
  const router = express.Router();
  router.use(requireUiReadToken(options, 'cost screen'));
  router.get('/summary', async (req, res) => {
    const query = new URLSearchParams();
    if (typeof req.query.period === 'string') query.set('period', req.query.period);
    if (typeof req.query.days === 'string') query.set('days', req.query.days);
    const token = readToken(options.envFile, options.env) ?? '';
    try {
      await relayJson(res, await options.fetchImpl(gatewayRequestUrl(options.gatewayUrl, `/cost/summary?${query.toString()}`), { headers: upstreamHeaders(token, undefined), signal: AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS) }));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });
  return router;
}

/** The gateway's `/pr-templates` sits behind the read token too, so the Setup picker sends it the same way. */
function prTemplatesProxyRouter(options: ProxyOptions): express.Router {
  const router = express.Router();
  router.use(requireUiReadToken(options, 'PR template picker'));
  router.get('/', async (_req, res) => {
    const token = readToken(options.envFile, options.env) ?? '';
    try {
      await relayJson(res, await options.fetchImpl(gatewayRequestUrl(options.gatewayUrl, '/pr-templates'), { headers: upstreamHeaders(token, undefined), signal: AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS) }));
    } catch {
      gatewayUnreachable(res, options.gatewayUrl);
    }
  });
  return router;
}

/** Secrets are refused before any file is touched; the 400 body carries the shell line the page shows instead of an input. */
function settingsRouter(context: CliContext): express.Router {
  const router = express.Router();

  router.get('/', (_req, res) => {
    res.json(settingsView(context));
  });

  router.post('/', (req, res) => {
    const parsed = setBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'body must be {"key": "SETTING_NAME", "value": "text"}' });
      return;
    }
    const result = configSet(context, `${parsed.data.key}=${parsed.data.value}`);
    res.status(statusFor(result)).json(result);
  });

  router.delete('/:key', (req, res) => {
    const key = settingKeySchema.safeParse(req.params.key);
    if (!key.success) {
      res.status(400).json({ error: 'setting name is invalid' });
      return;
    }
    const result = configUnset(context, key.data);
    res.status(statusFor(result)).json(result);
  });

  return router;
}

export function createUiApp(options: UiServerOptions): express.Express {
  const commands: UiCommands = { doctor: (context) => doctorCommand(context), demo: (context) => demoCommand(context), ...options.commands };
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);

  app.use('/api', requireLocalCaller(options.port, options.token));
  /** A ticket description can be long, so this route has its own body limit; every other route keeps the small one. */
  const ticketJson = express.json({ limit: TICKET_BODY_LIMIT });
  const smallJson = express.json({ limit: BODY_LIMIT });
  app.use('/api', (req, res, next) => (req.path === '/tickets' ? ticketJson(req, res, next) : smallJson(req, res, next)));

  app.get('/api/doctor', async (_req, res) => {
    res.json(await commands.doctor(options.context));
  });
  app.get('/api/check', (_req, res) => {
    res.json(configCheck(options.context));
  });
  app.use('/api/settings', settingsRouter(options.context));

  /** Whether the gateway answers its health check, for the sidebar. Never fails the request: "down" is an answer. */
  app.get('/api/status', async (_req, res) => {
    const fetchImpl = options.fetchImpl ?? fetch;
    try {
      const upstream = await fetchImpl(gatewayRequestUrl(options.gatewayUrl, '/healthz'), { signal: AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS) });
      res.json({ gateway: upstream.ok ? 'up' : 'unhealthy', gatewayUrl: withoutUserinfo(options.gatewayUrl) });
    } catch {
      res.json({ gateway: 'down', gatewayUrl: withoutUserinfo(options.gatewayUrl) });
    }
  });

  /**
   * Sends one ticket to the gateway, signed here. The signing secret comes from the same merged view Setup shows
   * (the .env file, with the shell on top), never from the page itself, so a secret set only in .env still works.
   */
  app.post('/api/tickets', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const built = buildTicket({ title: body.title, body: body.body, kind: body.kind });
    if (!built.ok) {
      res.status(400).json({ error: built.error });
      return;
    }
    const secret = contextEnv(options.context).WEBHOOK_SECRET;
    if (!isSecretSet(secret) || secret === undefined) {
      res.status(422).json({ error: 'WEBHOOK_SECRET is not set in .env or the shell that started the ui, so the ticket can not be signed', fix: 'Add WEBHOOK_SECRET=... to .env, or export it in the shell that starts the ui; a secret is never typed into this page. Then start the ui again.' });
      return;
    }
    const fetchImpl = options.fetchImpl ?? fetch;
    try {
      const upstream = await fetchImpl(gatewayRequestUrl(options.gatewayUrl, '/sources/generic-json'), {
        method: 'POST',
        headers: { 'content-type': 'application/json', [SIGNATURE_HEADER]: built.signatureFor(secret) },
        body: built.raw,
        signal: AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS),
      });
      const answer = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
      res.status(upstream.status).json({ ...answer, id: built.id });
    } catch {
      res.status(502).json({ error: `the gateway at ${withoutUserinfo(options.gatewayUrl)} did not answer`, fix: 'Start the gateway from the Dashboard, or check GATEWAY_URL.' });
    }
  });

  /** One demo at a time: it builds a temp repo and runs the whole pipeline, so two at once would just fight for the CPU. */
  let demoRunning = false;
  app.post('/api/demo', async (_req, res) => {
    if (demoRunning) {
      res.status(409).json({ error: 'a demo is already running; wait for it to finish' });
      return;
    }
    demoRunning = true;
    try {
      res.json(await commands.demo(options.context));
    } finally {
      demoRunning = false;
    }
  });

  /** The UI can start and stop only the programs in SERVICE_IDS, with no arguments from the request. */
  const root = path.resolve(options.distDir, '..', '..');
  const services = options.services ?? new ServiceManager((id) => (id === 'gateway' ? gatewayLaunch(root) : undefined));
  app.locals.services = services;
  const serviceId = (value: unknown): ServiceId | undefined => SERVICE_IDS.find((id) => id === value);
  const refuse = (res: Response, error: unknown): void => {
    if (!(error instanceof ServiceRefusal)) throw error;
    res.status(error.status).json({ error: error.message, fix: error.fix });
  };
  /**
   * A gateway on the port Start would use, answering its health check, that this page did not start is `external`, so
   * Start is not offered on a busy port. A GATEWAY_URL that is not a valid address names no port, so the list is
   * answered as it is, the way `/api/status` answers `down` rather than failing.
   */
  app.get('/api/services', async (_req, res) => {
    const fetchImpl = options.fetchImpl ?? fetch;
    const startPort = contextEnv(options.context).PORT ?? DEFAULT_GATEWAY_PORT;
    const collides = parsedUrl(options.gatewayUrl.trim())?.port === startPort;
    // Promise.resolve().then turns a throw from gatewayRequestUrl into a rejection, so it lands in the `() => false` below.
    const answers = collides && (await Promise.resolve().then(() => fetchImpl(gatewayRequestUrl(options.gatewayUrl, '/healthz'), { signal: AbortSignal.timeout(UPSTREAM_CONNECT_TIMEOUT_MS) })).then((upstream) => upstream.ok, () => false));
    res.json({ services: services.list().map((service) => (service.id === 'gateway' && answers && (service.state === 'stopped' || service.state === 'exited') ? { id: service.id, state: 'external' as const } : service)) });
  });
  app.get('/api/services/:id/log', (req, res) => {
    const id = serviceId(req.params.id);
    if (id === undefined) return void res.status(404).json({ error: 'no such service' });
    res.json({ lines: services.logTail(id) });
  });
  app.post('/api/services/:id/:action', async (req, res) => {
    const id = serviceId(req.params.id);
    const action = req.params.action;
    if (id === undefined) return void res.status(404).json({ error: 'no such service' });
    if (action !== 'start' && action !== 'stop' && action !== 'restart') return void res.status(404).json({ error: 'no such action' });
    try {
      if (action !== 'start') await services.stop(id);
      if (action !== 'stop') services.start(id, gatewayEnv(options.context.envFile, options.context.cwd, options.context.env));
      res.json({ service: services.status(id) });
    } catch (error) {
      refuse(res, error);
    }
  });

  /** Read-only. A path is checked by `readDoc`, so nothing outside the docs folder can be asked for. */
  const docsDir = options.docsDir ?? path.join(path.resolve(options.distDir, '..', '..'), 'docs');
  app.get('/api/docs', (_req, res) => {
    const pages = listDocs(docsDir);
    if (pages.length === 0) {
      res.status(404).json({ error: `no documentation found in ${docsDir}`, fix: 'The docs folder ships with the repository, not with the container image. Run `factory ui` from a checkout.' });
      return;
    }
    res.json({ pages });
  });
  app.get('/api/docs/search', (req, res) => {
    const query = typeof req.query.q === 'string' ? req.query.q.slice(0, 100) : '';
    res.json({ hits: searchDocs(docsDir, query) });
  });
  app.get('/api/docs/page', (req, res) => {
    const requested = typeof req.query.path === 'string' ? req.query.path : '';
    const text = readDoc(docsDir, requested);
    if (text === undefined) {
      res.status(404).json({ error: 'no such page' });
      return;
    }
    res.json({ path: requested, text });
  });

  app.use('/api/monitor', monitorRouter({ gatewayUrl: options.gatewayUrl, env: options.context.env, envFile: options.context.envFile, cwd: options.context.cwd, fetchImpl: options.fetchImpl ?? fetch }));
  app.use('/api/cost', costProxyRouter({ gatewayUrl: options.gatewayUrl, env: options.context.env, envFile: options.context.envFile, cwd: options.context.cwd, fetchImpl: options.fetchImpl ?? fetch }));
  app.use('/api/pr-templates', prTemplatesProxyRouter({ gatewayUrl: options.gatewayUrl, env: options.context.env, envFile: options.context.envFile, cwd: options.context.cwd, fetchImpl: options.fetchImpl ?? fetch }));

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'no such api route' });
  });
  app.use((error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const status = typeof error === 'object' && error !== null && 'status' in error && typeof error.status === 'number' ? error.status : 500;
    res.status(status).json({ error: bodyErrorMessage(status, req.path) });
  });

  app.get(['/', '/index.html', '/app.js', '/mermaid.js', '/app.css', '/tokens.css', '/flow.css', '/theme-init.js', '/logo-mark.png', '/favicon.png'], serveStatic(options.distDir));
  app.use((_req, res) => {
    res.status(404).type('text/plain').send('not found');
  });
  return app;
}

/** Any other host is refused here, so no flag or env value can expose the server beyond this machine. */
export function listenUi(app: express.Express, port: number, host: string = LOOPBACK_HOST): Promise<Server> {
  if (host !== LOOPBACK_HOST) return Promise.reject(new Error(`ui server binds ${LOOPBACK_HOST} only, not ${host}`));
  return new Promise((resolve, reject) => {
    const server = app.listen(port, LOOPBACK_HOST);
    /** A program started from the page must not outlive it: `exit` does not run on a signal, so the signals are handled too. */
    const stopServices = (): void => (app.locals.services as ServiceManager | undefined)?.killAll();
    process.once('exit', stopServices);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      process.once(signal, () => {
        stopServices();
        process.exit(0);
      });
    }
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}
