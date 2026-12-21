import { createHash } from 'node:crypto';
import type { Config } from '../config/env';
import type { EventSink, RunEventInput } from '../ports/run-event';
import { parseOtlpHeaders } from './otel-headers';
import { mapRunEvent, type OtelAttributeValue, type OtelAttributes } from './otel-mapping';

/**
 * Sends run events as OpenTelemetry traces to a collector, over OTLP/HTTP with the JSON encoding (ADR 0141).
 * Read from the OTLP protocol document of `open-telemetry/opentelemetry-proto` at commit
 * 0373fe874d44dc914aff4d7e9bc1e064d4a10a50 (`docs/specification.md`, "JSON Protobuf Encoding", and `trace/v1/trace.proto`):
 * ids are hex strings, enums are integers, 64-bit numbers are decimal strings, keys are lowerCamelCase.
 * Batch limits follow the defaults of the SDK specification (queue 2048, batch 512, delay 5 s) and the 10 s export timeout.
 *
 * A start-up warning is logged once when headers are set and the endpoint is plain `http:` to a host that is not on this machine or a private network; export still starts.
 * Safety: `emit` never throws; a failed or slow export is logged (status and address only) and its spans are dropped;
 * both the queue and the table of open spans are bounded; the headers are used for the request and never logged.
 * Requests use `redirect: 'error'`, so the trace body and the headers are only ever sent to the address that was configured.
 * Shutdown spends one deadline (the request timeout, at most MAX_SHUTDOWN_MS) on the whole queue, so it fits the 30 second
 * termination grace of the compose file and the Bicep template. A run still in flight at shutdown has no span.
 * Built only when OTEL_EXPORT_ENABLED is the lower-case word `true` (src/config/env.ts) and the endpoint is set.
 */

export const DEFAULT_MAX_QUEUE = 2048;
export const DEFAULT_MAX_BATCH = 512;
export const DEFAULT_FLUSH_INTERVAL_MS = 5000;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_OPEN_SPANS = 1024;
/** The longest `close()` waits for the whole queue, however long the request timeout is: well inside the 30 second termination grace (docker-compose.yml, infra/main.bicep) that also covers the jobs. */
export const MAX_SHUTDOWN_MS = 10_000;
/** The most of a collector's reply that is read to look for rejected spans; a real partial-success body is a few hundred bytes. */
export const MAX_RESPONSE_BYTES = 64 * 1024;

const SERVICE_NAME = 'ai-software-factory';
const SCOPE_NAME = 'ai-software-factory.run-events';
const SPAN_KIND_INTERNAL = 1;
const STATUS_CODE_ERROR = 2;

export interface OtelLogger {
  warn(fields: Record<string, unknown>, message: string): void;
  debug?(fields: Record<string, unknown>, message: string): void;
}

export interface OtelSinkOptions {
  /** Base address of the collector; `v1/traces` is added. */
  endpoint: string;
  /** Extra request headers. Used for the request only; never logged. */
  headers?: Record<string, string>;
  fetch?: typeof fetch;
  logger: OtelLogger;
  /** One export request may take this long, in milliseconds. */
  timeoutMs?: number;
  /** Finished spans waiting to be sent; a span that arrives when the queue is full is dropped. */
  maxQueue?: number;
  maxBatch?: number;
  flushIntervalMs?: number;
  /** Spans started and not yet ended; when full, the oldest is dropped. */
  maxOpenSpans?: number;
  now?: () => Date;
}

export interface OtelSink extends EventSink {
  /** Sends everything queued; resolves when done, and never rejects. */
  flush(): Promise<void>;
  /** Stops the timer, stops taking events and sends what is queued, for at most the request timeout (capped at MAX_SHUTDOWN_MS) in total; what is left then is counted and dropped. */
  close(): Promise<void>;
  stats(): { queued: number; open: number; dropped: number };
}

interface JsonKeyValue { key: string; value: Record<string, string | boolean | number> }
interface JsonSpanEvent { timeUnixNano: string; name: string; attributes: JsonKeyValue[] }
interface JsonSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: JsonKeyValue[];
  events?: JsonSpanEvent[];
  status?: { code: number };
}

interface OpenSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  startNano: bigint;
  attributes: OtelAttributes;
  events: JsonSpanEvent[];
}

/**
 * `<base>/v1/traces`, with exactly one slash between them; a path in the base is kept (OTLP exporter specification, "Endpoint URLs for OTLP/HTTP").
 * The suffix goes on the path, so a query stays after it; a fragment is dropped. The settings reject both, so this only matters to a direct caller.
 */
export function tracesUrl(base: string): string {
  const url = new URL(base);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`;
  url.hash = '';
  return url.toString();
}

function hex(seed: string, length: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, length);
}

function toKeyValues(attributes: OtelAttributes): JsonKeyValue[] {
  return Object.entries(attributes).flatMap(([key, value]) => (value === undefined ? [] : [{ key, value: toAnyValue(value) }]));
}

function toAnyValue(value: OtelAttributeValue): Record<string, string | boolean | number> {
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  return Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value };
}

function nanos(timestamp: string | undefined, now: () => Date): bigint {
  const parsed = timestamp === undefined ? Number.NaN : Date.parse(timestamp);
  return BigInt(Number.isNaN(parsed) ? now().getTime() : parsed) * 1_000_000n;
}

/** The address only: scheme, host and port. A path or query can hold a key, so it is never logged. */
function originOf(endpoint: string): string {
  try {
    return new URL(endpoint).origin;
  } catch {
    return 'invalid-endpoint';
  }
}

/** True for an IPv4 address in 127/8 (loopback), 10/8, 172.16/12, 192.168/16 (RFC 1918 private) or 169.254/16 (link-local). */
function isLocalIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (match === null) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

/**
 * True when the host is on this machine or on a private network, so a collector there is not reached across the open internet:
 * `localhost`, `*.localhost`, loopback (`127.0.0.0/8`, `::1`), private ranges (`10/8`, `172.16/12`, `192.168/16`, IPv6 `fc00::/7`)
 * and link-local (`169.254/16`, `fe80::/10`). A name that is not an IP address and not localhost is not known to be private, so it is false.
 * `host` is a URL hostname: lower-case, IPv6 in square brackets, IPv4 already in dotted form.
 */
export function isLocalOrPrivateHost(host: string): boolean {
  const name = host.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (name === 'localhost' || name.endsWith('.localhost')) return true;
  if (isLocalIpv4(name)) return true;
  if (name === '::1' || /^f[cd][0-9a-f]{2}:/.test(name) || /^fe[89ab][0-9a-f]:/.test(name)) return true;
  // An IPv4 address written in IPv6 form (`::ffff:7f00:1`) is judged as the IPv4 address.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(name);
  if (mapped !== null) {
    const [high, low] = [parseInt(mapped[1] as string, 16), parseInt(mapped[2] as string, 16)];
    return isLocalIpv4(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  return false;
}

/** The host to name in the plain-http warning, or undefined when no warning is due: the endpoint is https, or on this machine or a private network, or is not an address. */
function plainHttpHost(endpoint: string): string | undefined {
  try {
    const url = new URL(endpoint);
    return url.protocol === 'http:' && !isLocalOrPrivateHost(url.hostname) ? url.hostname : undefined;
  } catch {
    return undefined;
  }
}

export function createOtelSink(options: OtelSinkOptions): OtelSink {
  const { logger } = options;
  const exposedHost = Object.keys(options.headers ?? {}).length > 0 ? plainHttpHost(options.endpoint) : undefined;
  if (exposedHost !== undefined) {
    // Once, when the sink is built (one sink per process). Scheme and host only: never a header name or value, the path or a query.
    logger.warn({ scheme: 'http', host: exposedHost }, 'trace export sends headers that may carry credentials over plain http to a collector that is not on this machine or a private network, so they travel unencrypted; use an https endpoint');
  }
  const send = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const maxQueue = options.maxQueue ?? DEFAULT_MAX_QUEUE;
  const maxBatch = Math.min(options.maxBatch ?? DEFAULT_MAX_BATCH, maxQueue);
  const maxOpen = options.maxOpenSpans ?? DEFAULT_MAX_OPEN_SPANS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const url = tracesUrl(options.endpoint);
  const address = originOf(options.endpoint);
  const requestHeaders = { ...options.headers, 'Content-Type': 'application/json' };

  const open = new Map<string, OpenSpan>();
  const queue: JsonSpan[] = [];
  let dropped = 0;
  let warnedFull = false;
  let sequence = 0;
  let closed = false;
  let running: Promise<void> | undefined;
  /** Aborted when the shutdown deadline passes; every request carries its signal, so the active one is cancelled. */
  const shutdown = new AbortController();

  const keyOf = (runId: string, step: string | undefined) => `${runId}\u0000${step ?? ''}`;

  function enqueue(span: JsonSpan): void {
    if (queue.length >= maxQueue) {
      dropped += 1;
      if (!warnedFull) {
        warnedFull = true;
        logger.warn({ endpoint: address, maxQueue }, 'trace export queue is full; dropping spans until the collector catches up');
      }
      return;
    }
    queue.push(span);
    if (queue.length >= maxBatch) void flush();
  }

  function begin(key: string, span: OpenSpan): void {
    if (!open.has(key) && open.size >= maxOpen) {
      const oldest = open.keys().next().value;
      if (oldest !== undefined) {
        open.delete(oldest);
        dropped += 1;
      }
    }
    open.set(key, span);
  }

  function handle(event: RunEventInput): void {
    const mapped = mapRunEvent(event);
    if (mapped === undefined) return;
    const { runId, step } = mapped.correlation;
    const at = nanos(mapped.timestamp, now);
    const key = keyOf(runId, step);
    const traceId = hex(`trace:${runId}`, 32);
    const runSpanId = hex(`span:${runId}:run`, 16);

    if (mapped.signal === 'span.start') {
      sequence += 1;
      const isRun = step === undefined;
      begin(key, {
        traceId,
        spanId: isRun ? runSpanId : hex(`span:${runId}:step:${step}:${sequence}`, 16),
        ...(isRun ? {} : { parentSpanId: runSpanId }),
        name: mapped.name,
        startNano: at,
        attributes: mapped.attributes,
        events: [],
      });
      return;
    }
    const current = open.get(key);
    if (current === undefined) {
      logger.debug?.({ type: event.type }, 'trace export saw an end or gate event for a span it did not start; ignored');
      return;
    }
    if (mapped.signal === 'span.pause') {
      // The engine returns `paused` after gate.waiting and sends no step.finished or run.finished for this run id; the resume runs
      // the rest under a new run id. So both spans end here, marked paused, or the gate event would never leave the process.
      current.events.push({ timeUnixNano: String(at), name: mapped.name, attributes: toKeyValues(mapped.attributes) });
      finish(key, current, at, { 'factory.step.paused': true });
      const run = open.get(keyOf(runId, undefined));
      if (run !== undefined) finish(keyOf(runId, undefined), run, at, { 'factory.run.paused': true });
      return;
    }
    finish(key, current, at, mapped.attributes, mapped.status);
  }

  function finish(key: string, current: OpenSpan, at: bigint, attributes: OtelAttributes, status?: 'error'): void {
    open.delete(key);
    enqueue({
      traceId: current.traceId,
      spanId: current.spanId,
      ...(current.parentSpanId === undefined ? {} : { parentSpanId: current.parentSpanId }),
      name: current.name,
      kind: SPAN_KIND_INTERNAL,
      startTimeUnixNano: String(current.startNano),
      endTimeUnixNano: String(at < current.startNano ? current.startNano : at),
      attributes: toKeyValues({ ...current.attributes, ...attributes }),
      ...(current.events.length > 0 ? { events: current.events } : {}),
      ...(status === 'error' ? { status: { code: STATUS_CODE_ERROR } } : {}),
    });
  }

  /** Reads at most MAX_RESPONSE_BYTES of the reply, inside the request's own deadline; undefined when there is nothing to read or it fails. */
  async function readBody(response: Response): Promise<string | undefined> {
    const reader = response.body?.getReader();
    if (reader === undefined) return undefined;
    const decoder = new TextDecoder();
    let text = '';
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return text;
        // Count the bytes first: a chunk that would pass the cap is never decoded.
        received += value.byteLength;
        if (received > MAX_RESPONSE_BYTES) return undefined;
        text += decoder.decode(value, { stream: true });
      }
    } catch {
      return undefined;
    } finally {
      void reader.cancel().catch(() => undefined);
    }
  }

  /** A 2xx reply can still say some spans were rejected (`partialSuccess.rejectedSpans`, an int64 so JSON may give a string). Only that number is read; `errorMessage` is collector text and is never logged. */
  function rejectedBy(body: string | undefined): number {
    if (body === undefined || body.trim() === '') return 0;
    try {
      const parsed = JSON.parse(body) as { partialSuccess?: { rejectedSpans?: unknown } } | null;
      const rejected = Number(parsed?.partialSuccess?.rejectedSpans);
      return Number.isInteger(rejected) && rejected > 0 ? rejected : 0;
    } catch {
      return 0;
    }
  }

  async function sendBatch(batch: JsonSpan[]): Promise<void> {
    const body = JSON.stringify({
      resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: SERVICE_NAME } }] }, scopeSpans: [{ scope: { name: SCOPE_NAME }, spans: batch }] }],
    });
    try {
      // `redirect: 'error'`: a redirect would re-send the body and any custom header (an access key) to another address.
      const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), shutdown.signal]);
      const response = await send(url, { method: 'POST', headers: requestHeaders, body, signal, redirect: 'error' });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        dropped += batch.length;
        logger.warn({ endpoint: address, status: response.status, dropped: batch.length }, 'trace export was refused by the collector; the spans are dropped');
        return;
      }
      // A collector cannot reject more spans than were sent.
      const rejected = Math.min(rejectedBy(await readBody(response)), batch.length);
      if (rejected > 0) {
        dropped += rejected;
        logger.warn({ endpoint: address, rejected, sent: batch.length }, 'trace export was partly refused by the collector; the rejected spans are dropped');
      }
    } catch (error) {
      dropped += batch.length;
      // Only the error's name: its message can echo the address or a header.
      logger.warn({ endpoint: address, error: error instanceof Error ? error.name : 'Error', dropped: batch.length }, 'trace export failed; the spans are dropped');
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      if (shutdown.signal.aborted) {
        // The shutdown deadline has passed: what is left is counted and dropped, not sent.
        dropped += queue.length;
        queue.length = 0;
        return;
      }
      warnedFull = false;
      await sendBatch(queue.splice(0, maxBatch));
    }
  }

  /** Waits for a drain in progress, then looks again: a span queued while it was settling (or after an unawaited flush) must not be left behind. */
  async function flush(): Promise<void> {
    for (;;) {
      if (running === undefined) {
        if (queue.length === 0) return;
        running = drain().finally(() => { running = undefined; });
      }
      await running;
    }
  }

  const timer = setInterval(() => void flush(), options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS);
  timer.unref();

  return {
    emit(event) {
      if (closed) return;
      try {
        handle(event);
      } catch (error) {
        logger.warn({ error: error instanceof Error ? error.name : 'Error' }, 'trace export could not map a run event; it is skipped');
      }
    },
    flush,
    async close() {
      closed = true;
      clearInterval(timer);
      // One deadline for the whole queue, not one timeout per batch (and never past MAX_SHUTDOWN_MS).
      const deadline = setTimeout(() => shutdown.abort(), Math.min(timeoutMs, MAX_SHUTDOWN_MS));
      try {
        await flush();
      } finally {
        clearTimeout(deadline);
      }
    },
    stats: () => ({ queued: queue.length, open: open.size, dropped }),
  };
}

export type OtelConfig = Pick<Config, 'OTEL_EXPORT_ENABLED' | 'OTEL_EXPORTER_OTLP_ENDPOINT' | 'OTEL_EXPORTER_OTLP_HEADERS' | 'OTEL_EXPORTER_OTLP_TIMEOUT'>;

/**
 * Builds the exporter only when OTEL_EXPORT_ENABLED is true and the endpoint is set; otherwise returns undefined and
 * nothing is created, no timer and no network. Switched on with no endpoint, it says so once and stays off.
 */
export function otelSinkFromConfig(config: OtelConfig, logger: OtelLogger, fetchFn?: typeof fetch): OtelSink | undefined {
  if (!config.OTEL_EXPORT_ENABLED) return undefined;
  if (config.OTEL_EXPORTER_OTLP_ENDPOINT === undefined) {
    logger.warn({}, 'OTEL_EXPORT_ENABLED is true but OTEL_EXPORTER_OTLP_ENDPOINT is not set; trace export stays off');
    return undefined;
  }
  return createOtelSink({
    endpoint: config.OTEL_EXPORTER_OTLP_ENDPOINT,
    headers: parseOtlpHeaders(config.OTEL_EXPORTER_OTLP_HEADERS),
    timeoutMs: config.OTEL_EXPORTER_OTLP_TIMEOUT,
    logger,
    ...(fetchFn === undefined ? {} : { fetch: fetchFn }),
  });
}
