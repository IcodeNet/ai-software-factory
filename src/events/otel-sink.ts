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
 * Safety: `emit` never throws; a failed or slow export is logged (status and address only) and its spans are dropped;
 * both the queue and the table of open spans are bounded; the headers are used for the request and never logged.
 */

export const DEFAULT_MAX_QUEUE = 2048;
export const DEFAULT_MAX_BATCH = 512;
export const DEFAULT_FLUSH_INTERVAL_MS = 5000;
export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_OPEN_SPANS = 1024;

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
  /** Stops the timer, stops taking events and sends what is queued. */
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

/** `<base>/v1/traces`, with exactly one slash between them; a path in the base is kept (OTLP exporter specification, "Endpoint URLs for OTLP/HTTP"). */
export function tracesUrl(base: string): string {
  return `${base.endsWith('/') ? base : `${base}/`}v1/traces`;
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

export function createOtelSink(options: OtelSinkOptions): OtelSink {
  const { logger } = options;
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
    if (mapped.signal === 'span.event') {
      current.events.push({ timeUnixNano: String(at), name: mapped.name, attributes: toKeyValues(mapped.attributes) });
      return;
    }
    open.delete(key);
    enqueue({
      traceId: current.traceId,
      spanId: current.spanId,
      ...(current.parentSpanId === undefined ? {} : { parentSpanId: current.parentSpanId }),
      name: current.name,
      kind: SPAN_KIND_INTERNAL,
      startTimeUnixNano: String(current.startNano),
      endTimeUnixNano: String(at < current.startNano ? current.startNano : at),
      attributes: toKeyValues({ ...current.attributes, ...mapped.attributes }),
      ...(current.events.length > 0 ? { events: current.events } : {}),
      ...(mapped.status === 'error' ? { status: { code: STATUS_CODE_ERROR } } : {}),
    });
  }

  async function sendBatch(batch: JsonSpan[]): Promise<void> {
    const body = JSON.stringify({
      resourceSpans: [{ resource: { attributes: [{ key: 'service.name', value: { stringValue: SERVICE_NAME } }] }, scopeSpans: [{ scope: { name: SCOPE_NAME }, spans: batch }] }],
    });
    try {
      const response = await send(url, { method: 'POST', headers: requestHeaders, body, signal: AbortSignal.timeout(timeoutMs) });
      void response.body?.cancel().catch(() => undefined);
      if (!response.ok) {
        dropped += batch.length;
        logger.warn({ endpoint: address, status: response.status, dropped: batch.length }, 'trace export was refused by the collector; the spans are dropped');
      }
    } catch (error) {
      dropped += batch.length;
      // Only the error's name: its message can echo the address or a header.
      logger.warn({ endpoint: address, error: error instanceof Error ? error.name : 'Error', dropped: batch.length }, 'trace export failed; the spans are dropped');
    }
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      warnedFull = false;
      await sendBatch(queue.splice(0, maxBatch));
    }
  }

  function flush(): Promise<void> {
    if (running === undefined) running = drain().finally(() => { running = undefined; });
    return running;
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
      await flush();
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
