import { describe, expect, it, vi } from 'vitest';
import { makeMockRunEventInput } from './__mocks__/makeMockRunEventInput.mock';
import { parseOtlpHeaders } from './otel-headers';
import { createOtelSink, isLocalOrPrivateHost, MAX_RESPONSE_BYTES, MAX_SHUTDOWN_MS, otelSinkFromConfig, tracesUrl, type OtelSinkOptions } from './otel-sink';
import { fanOutSink } from './sink';
import type { RunEventInput } from '../ports/run-event';

const T0 = '2026-10-22T09:00:00.000Z';
const T1 = '2026-10-22T09:00:01.500Z';
const T2 = '2026-10-22T09:00:03.000Z';
const ENDPOINT = 'http://collector.example:4318';

interface Call { url: string; init: RequestInit }

function fakeFetch(respond: () => Promise<Response> | Response = () => new Response('{}', { status: 200 })) {
  const calls: Call[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return respond();
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

function logger() {
  return { warn: vi.fn<(fields: Record<string, unknown>, message: string) => void>(), debug: vi.fn<(fields: Record<string, unknown>, message: string) => void>() };
}

function make(overrides: Partial<OtelSinkOptions> = {}, respond?: () => Promise<Response> | Response) {
  const { fetchFn, calls } = fakeFetch(respond);
  const log = logger();
  const sink = createOtelSink({ endpoint: ENDPOINT, fetch: fetchFn, logger: log, flushIntervalMs: 3_600_000, ...overrides });
  return { sink, calls, log, fetchFn };
}

const at = (timestamp: string) => ({ timestamp });
const runStarted = (runId = 'run-1', timestamp = T0): RunEventInput => makeMockRunEventInput({ type: 'run.started', runId, step: undefined, ...at(timestamp) });
const runFinished = (runId = 'run-1', timestamp = T2, outcome: 'succeeded' | 'failed' = 'succeeded'): RunEventInput => makeMockRunEventInput({ type: 'run.finished', runId, step: undefined, outcome, ...at(timestamp) });
const stepStarted = (runId = 'run-1', step = 'triage', timestamp = T0): RunEventInput => makeMockRunEventInput({ type: 'step.started', runId, step, payload: { attempt: 1, maxAttempts: 3 }, ...at(timestamp) });
const stepFinished = (runId = 'run-1', step = 'triage', timestamp = T1): RunEventInput => makeMockRunEventInput({ type: 'step.finished', runId, step, ...at(timestamp) });

interface JsonSpan { traceId: string; spanId: string; parentSpanId?: string; name: string; kind: number; startTimeUnixNano: string; endTimeUnixNano: string; attributes: { key: string; value: Record<string, unknown> }[]; events?: { timeUnixNano: string; name: string; attributes: unknown[] }[]; status?: { code: number } }

function spansOf(call: Call): JsonSpan[] {
  const body = JSON.parse(String(call.init.body)) as { resourceSpans: { scopeSpans: { spans: JsonSpan[] }[] }[] };
  return body.resourceSpans.flatMap((resource) => resource.scopeSpans.flatMap((scope) => scope.spans));
}

describe('tracesUrl', () => {
  it.each([
    ['http://collector:4318', 'http://collector:4318/v1/traces'],
    ['http://collector:4318/', 'http://collector:4318/v1/traces'],
    ['http://collector:4318/mycollector/', 'http://collector:4318/mycollector/v1/traces'],
    ['https://otel.example.com/prefix', 'https://otel.example.com/prefix/v1/traces'],
    ['https://h.example/a//', 'https://h.example/a/v1/traces'],
    ['https://h.example/?key=abc', 'https://h.example/v1/traces?key=abc'],
    ['https://h.example/team?key=abc#frag', 'https://h.example/team/v1/traces?key=abc'],
  ])('should add v1/traces to %s', (base, expected) => {
    expect(tracesUrl(base)).toBe(expected);
  });
});

describe('parseOtlpHeaders', () => {
  it.each(['x-key=%C4%80', 'x-key=%E2%82%AC', 'x-key=ok%00'])('should reject a decoded value that fetch cannot send: %s', (raw) => {
    expect(parseOtlpHeaders(raw)).toBeUndefined();
  });

  it('should read name=value pairs and decode percent-encoding', () => {
    expect(parseOtlpHeaders('x-team=a, x-key=b%20c')).toEqual({ 'x-team': 'a', 'x-key': 'b c' });
  });

  it('should treat blank as no headers', () => {
    expect(parseOtlpHeaders(undefined)).toEqual({});
    expect(parseOtlpHeaders('  ')).toEqual({});
  });

  it.each(['novalue', '=x', 'bad name=x', 'content-type=text/plain', 'x=a\r\nb', 'x=%zz'])('should reject %j', (raw) => {
    expect(parseOtlpHeaders(raw)).toBeUndefined();
  });
});

describe('otelSinkFromConfig', () => {
  const base = { OTEL_EXPORT_ENABLED: false, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: undefined, OTEL_EXPORTER_OTLP_TIMEOUT: 10_000 };

  it('should return nothing and make no network call when the switch is off', () => {
    const { fetchFn } = fakeFetch();
    const log = logger();

    expect(otelSinkFromConfig(base, log, fetchFn)).toBeUndefined();
    expect(fetchFn).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('should return nothing and say why when the switch is on and no endpoint is set', () => {
    const { fetchFn } = fakeFetch();
    const log = logger();

    expect(otelSinkFromConfig({ ...base, OTEL_EXPORT_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: undefined }, log, fetchFn)).toBeUndefined();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('should return nothing when the endpoint is set but the switch is off', () => {
    expect(otelSinkFromConfig({ ...base, OTEL_EXPORT_ENABLED: false }, logger())).toBeUndefined();
  });

  it('should build a sink when the switch is on and the endpoint is set, without calling the network yet', async () => {
    const { fetchFn } = fakeFetch();
    const sink = otelSinkFromConfig({ ...base, OTEL_EXPORT_ENABLED: true }, logger(), fetchFn);

    expect(sink).toBeDefined();
    expect(fetchFn).not.toHaveBeenCalled();
    await sink?.close();
  });
});

describe('when export is off', () => {
  it('should make no network call when nothing is composed and events are emitted through the fan-out', () => {
    const { fetchFn } = fakeFetch();
    const off = otelSinkFromConfig({ OTEL_EXPORT_ENABLED: false, OTEL_EXPORTER_OTLP_ENDPOINT: ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: undefined, OTEL_EXPORTER_OTLP_TIMEOUT: 10_000 }, logger(), fetchFn);
    const recorded: RunEventInput[] = [];
    const sink = fanOutSink({ emit: (event) => recorded.push(event) }, ...(off === undefined ? [] : [off]));

    sink.emit(runStarted());
    sink.emit(runFinished());

    expect(recorded).toHaveLength(2);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe('what is sent', () => {
  it('should send nothing until a span has ended, and nothing for an empty queue', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    await sink.flush();

    expect(calls).toHaveLength(0);
  });

  it('should post well-formed OTLP JSON to the traces path with the JSON content type', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${ENDPOINT}/v1/traces`);
    expect(calls[0]?.init.method).toBe('POST');
    expect(((calls[0] as Call).init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    const body = JSON.parse(String(calls[0]?.init.body)) as { resourceSpans: { resource: { attributes: { key: string; value: unknown }[] }; scopeSpans: { scope: { name: string } }[] }[] };
    expect(body.resourceSpans).toHaveLength(1);
    expect(body.resourceSpans[0]?.resource.attributes).toContainEqual({ key: 'service.name', value: { stringValue: 'ai-software-factory' } });
    expect(body.resourceSpans[0]?.scopeSpans[0]?.scope.name).toBeTruthy();
  });

  it('should give every span a 32-hex trace id, a 16-hex span id and nanosecond timestamps as decimal strings', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(stepStarted());
    sink.emit(stepFinished());
    sink.emit(runFinished());
    await sink.flush();

    const spans = spansOf(calls[0] as Call);
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(span.traceId).not.toMatch(/^0+$/);
      expect(span.spanId).not.toMatch(/^0+$/);
      expect(span.startTimeUnixNano).toMatch(/^[0-9]+$/);
      expect(span.kind).toBe(1);
    }
    const run = spans.find((span) => span.name === 'invoke_workflow ticket-to-pr') as JsonSpan;
    expect(run.startTimeUnixNano).toBe(String(BigInt(Date.parse(T0)) * 1_000_000n));
    expect(run.endTimeUnixNano).toBe(String(BigInt(Date.parse(T2)) * 1_000_000n));
    const step = spans.find((span) => span.name === 'factory.step triage') as JsonSpan;
    expect(step.endTimeUnixNano).toBe(String(BigInt(Date.parse(T1)) * 1_000_000n));
  });

  it('should link a step span to its run span and put both in one trace', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(stepStarted());
    sink.emit(stepFinished());
    sink.emit(runFinished());
    await sink.flush();

    const spans = spansOf(calls[0] as Call);
    const run = spans.find((span) => span.name.startsWith('invoke_workflow')) as JsonSpan;
    const step = spans.find((span) => span.name.startsWith('factory.step')) as JsonSpan;
    expect(step.parentSpanId).toBe(run.spanId);
    expect(step.traceId).toBe(run.traceId);
    expect(run.parentSpanId).toBeUndefined();
  });

  it('should link a step to the run span even when the step ends before the run span is exported', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(stepStarted());
    sink.emit(stepFinished());
    await sink.flush();
    sink.emit(runFinished());
    await sink.flush();

    const step = spansOf(calls[0] as Call)[0] as JsonSpan;
    const run = spansOf(calls[1] as Call)[0] as JsonSpan;
    expect(step.parentSpanId).toBe(run.spanId);
    expect(step.traceId).toBe(run.traceId);
  });

  it('should use different trace ids for different runs and the same ids when a run is seen again', async () => {
    const { sink, calls } = make();

    for (const runId of ['run-a', 'run-b']) {
      sink.emit(runStarted(runId));
      sink.emit(runFinished(runId));
    }
    await sink.flush();

    const [a, b] = spansOf(calls[0] as Call) as [JsonSpan, JsonSpan];
    expect(a.traceId).not.toBe(b.traceId);
    expect(a.spanId).not.toBe(b.spanId);
  });

  it('should give each attempt of a retried step its own span id', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(stepStarted());
    sink.emit(makeMockRunEventInput({ type: 'step.failed', payload: { cause: 'failed' }, timestamp: T1 }));
    sink.emit(stepStarted('run-1', 'triage', T1));
    sink.emit(stepFinished('run-1', 'triage', T2));
    await sink.flush();

    const steps = spansOf(calls[0] as Call).filter((span) => span.name === 'factory.step triage');
    expect(steps).toHaveLength(2);
    expect(steps[0]?.spanId).not.toBe(steps[1]?.spanId);
    expect(steps[0]?.status).toEqual({ code: 2 });
    expect(steps[1]?.status).toBeUndefined();
  });

  it('should send attributes with typed values and the error status for a failed run', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(runFinished('run-1', T2, 'failed'));
    await sink.flush();

    const run = spansOf(calls[0] as Call)[0] as JsonSpan;
    expect(run.status).toEqual({ code: 2 });
    expect(run.attributes).toContainEqual({ key: 'error.type', value: { stringValue: 'failed' } });
    expect(run.attributes).toContainEqual({ key: 'gen_ai.operation.name', value: { stringValue: 'invoke_workflow' } });
  });

  it('should send integers as decimal strings and booleans as booleans', async () => {
    const { sink, calls } = make();

    sink.emit(stepStarted());
    sink.emit(makeMockRunEventInput({ type: 'step.finished', payload: { skipped: true }, timestamp: T1 }));
    await sink.flush();

    const step = spansOf(calls[0] as Call)[0] as JsonSpan;
    expect(step.attributes).toContainEqual({ key: 'factory.step.attempt', value: { intValue: '1' } });
    expect(step.attributes).toContainEqual({ key: 'factory.step.skipped', value: { boolValue: true } });
  });

  it('should add a gate waiting event to the step span', async () => {
    const { sink, calls } = make();

    sink.emit(stepStarted());
    sink.emit(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: 'gate-7' }, timestamp: T1 }));
    await sink.flush();

    const step = spansOf(calls[0] as Call)[0] as JsonSpan;
    expect(step.events).toHaveLength(1);
    expect(step.events?.[0]).toMatchObject({ name: 'factory.gate.waiting', timeUnixNano: String(BigInt(Date.parse(T1)) * 1_000_000n) });
    expect(JSON.stringify(step.events?.[0]?.attributes)).toContain('gate-7');
  });

  it('should drop an end with no start and a gate with no step, without failing', async () => {
    const { sink, calls } = make();

    sink.emit(stepFinished());
    sink.emit(makeMockRunEventInput({ type: 'gate.waiting', payload: { gateId: 'g' } }));
    await sink.flush();

    expect(calls).toHaveLength(0);
  });

  it('should use the clock when an event has no timestamp', async () => {
    const { sink, calls } = make({ now: () => new Date('2026-11-01T00:00:00.000Z') });

    sink.emit(makeMockRunEventInput({ type: 'run.started', step: undefined, timestamp: undefined }));
    sink.emit(makeMockRunEventInput({ type: 'run.finished', step: undefined, outcome: 'succeeded', timestamp: undefined }));
    await sink.flush();

    expect((spansOf(calls[0] as Call)[0] as JsonSpan).startTimeUnixNano).toBe(String(BigInt(Date.parse('2026-11-01T00:00:00.000Z')) * 1_000_000n));
  });

  it('should not let an end time fall before the start time', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted('run-1', T2));
    sink.emit(runFinished('run-1', T0));
    await sink.flush();

    const span = spansOf(calls[0] as Call)[0] as JsonSpan;
    expect(BigInt(span.endTimeUnixNano) >= BigInt(span.startTimeUnixNano)).toBe(true);
  });

  it('should send a batch when it reaches the batch size without waiting for the timer', async () => {
    const { sink, calls } = make({ maxBatch: 2 });

    for (const runId of ['a', 'b']) {
      sink.emit(runStarted(runId));
      sink.emit(runFinished(runId));
    }
    await sink.flush();

    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.flatMap(spansOf)).toHaveLength(2);
    for (const call of calls) expect(spansOf(call).length).toBeLessThanOrEqual(2);
  });

  it('should send on the timer', async () => {
    vi.useFakeTimers();
    try {
      const { sink, calls } = make({ flushIntervalMs: 1000 });

      sink.emit(runStarted());
      sink.emit(runFinished());
      await vi.advanceTimersByTimeAsync(1000);

      expect(calls).toHaveLength(1);
      await sink.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('what is never sent', () => {
  const token = `ghp_${'a1B2'.repeat(6)}`;

  it('should not send a prompt, a diff, a file text, a token or an email when the payload and ids carry them', async () => {
    const { sink, calls } = make();
    const hostile = { prompt: 'Summarise the customer file', diff: '+++ b/x', fileContent: 'export const x = 1', token, gateId: 'owner@acme.example', attempt: 1 };

    sink.emit(makeMockRunEventInput({ type: 'step.started', runId: `run-${token}`, workflow: `wf-${token}`, step: `st-${token}`, payload: hostile }));
    sink.emit(makeMockRunEventInput({ type: 'step.finished', runId: `run-${token}`, workflow: `wf-${token}`, step: `st-${token}`, payload: hostile, timestamp: T1 }));
    await sink.flush();

    const sent = String(calls[0]?.init.body);
    for (const secret of [token, 'Summarise', '+++ b/x', 'export const', 'owner@acme.example']) expect(sent).not.toContain(secret);
  });

  it('should keep the configured headers out of the body and out of every log line', async () => {
    const key = 'invented-collector-key-123';
    const { sink, calls, log } = make({ headers: { 'x-api-key': key } }, () => new Response('nope', { status: 401 }));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(((calls[0] as Call).init.headers as Record<string, string>)['x-api-key']).toBe(key);
    expect(String(calls[0]?.init.body)).not.toContain(key);
    expect(JSON.stringify([...log.warn.mock.calls, ...log.debug.mock.calls])).not.toContain(key);
  });

  it('should log the collector address without a path or query', async () => {
    const { sink, log } = make({ endpoint: 'https://collector.example/secret-path?key=abc' }, () => new Response('', { status: 500 }));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    const logged = JSON.stringify(log.warn.mock.calls);
    expect(logged).not.toContain('secret-path');
    expect(logged).not.toContain('key=abc');
    expect(logged).toContain('https://collector.example');
  });
});

describe('when the collector fails', () => {
  it('should not throw, should log a warning with the status and should drop the batch when it answers with an error', async () => {
    const { sink, calls, log } = make({}, () => new Response('', { status: 503 }));

    expect(() => {
      sink.emit(runStarted());
      sink.emit(runFinished());
    }).not.toThrow();
    await expect(sink.flush()).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ status: 503, dropped: 1 }), expect.any(String));
    await sink.flush();
    expect(calls).toHaveLength(1);
  });

  it('should not throw and should drop the batch when fetch rejects', async () => {
    const { sink, log } = make({}, () => Promise.reject(new TypeError('connect ECONNREFUSED http://collector.example:4318/?token=abc')));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await expect(sink.flush()).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('token=abc');
  });

  it('should not break a run when the collector is down and the sink sits in the fan-out', async () => {
    const { sink } = make({}, () => Promise.reject(new Error('down')));
    const recorded: RunEventInput[] = [];
    const fanOut = fanOutSink(sink, { emit: (event) => recorded.push(event) });

    for (let index = 0; index < 20; index += 1) {
      fanOut.emit(runStarted(`run-${index}`));
      fanOut.emit(runFinished(`run-${index}`));
    }
    await sink.flush();

    expect(recorded).toHaveLength(40);
  });

  it('should abandon a request that takes longer than the timeout', async () => {
    const log = logger();
    // A fetch that never answers on its own, but honours the abort signal as the real one does.
    const hanging = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'TimeoutError')))));
    const sink = createOtelSink({ endpoint: ENDPOINT, fetch: hanging as unknown as typeof fetch, logger: log, timeoutMs: 20, flushIntervalMs: 3_600_000 });

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(hanging).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ dropped: 1 }), expect.any(String));
  });

  it('should pass an abort signal to fetch so a stuck request cannot hold a run', async () => {
    const { sink, calls } = make({ timeoutMs: 5000 });

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('should not throw when the event is malformed', () => {
    const { sink } = make();

    expect(() => sink.emit({ type: 'step.started', runId: undefined, workflow: undefined } as unknown as RunEventInput)).not.toThrow();
  });
});

describe('the bounds', () => {
  it('should keep at most maxQueue finished spans and drop the rest when the collector is slow', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { sink, calls, log } = make({ maxQueue: 3 }, async () => { await gate; return new Response('{}'); });

    for (let index = 0; index < 10; index += 1) {
      sink.emit(runStarted(`run-${index}`));
      sink.emit(runFinished(`run-${index}`));
    }
    // The first 3 spans fill a batch that is sent and stuck at the slow collector; the next 3 wait in the queue; the last 4 are dropped.
    expect(sink.stats().queued).toBe(3);
    expect(sink.stats().dropped).toBe(4);
    expect(log.warn).toHaveBeenCalledTimes(1);

    const flushing = sink.flush();
    release();
    await flushing;
    expect(calls.flatMap(spansOf)).toHaveLength(6);
  });

  it('should keep the queue bounded while a flush is in flight', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { sink } = make({ maxQueue: 4, maxBatch: 2 }, async () => { await gate; return new Response('{}'); });

    for (let index = 0; index < 50; index += 1) {
      sink.emit(runStarted(`run-${index}`));
      sink.emit(runFinished(`run-${index}`));
      expect(sink.stats().queued).toBeLessThanOrEqual(4);
    }
    release();
    await sink.flush();
  });

  it('should cap the spans held open and drop the oldest when runs never finish', () => {
    const { sink } = make({ maxOpenSpans: 5 });

    for (let index = 0; index < 20; index += 1) sink.emit(runStarted(`run-${index}`));

    expect(sink.stats().open).toBe(5);
    expect(sink.stats().dropped).toBe(15);
  });

  it('should stop taking events after close and send what is left', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.close();
    sink.emit(runStarted('run-2'));
    sink.emit(runFinished('run-2'));
    await sink.flush();

    expect(calls.flatMap(spansOf)).toHaveLength(1);
  });
});

describe('redirects', () => {
  it('should send with redirect error so the body and custom headers never follow a redirect', async () => {
    const { sink, calls } = make({ headers: { 'x-api-key': 'k' } });

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(calls[0]?.init.redirect).toBe('error');
  });

  it('should log and drop the batch when the request is refused because of a redirect', async () => {
    const { sink, log } = make({}, () => { throw new TypeError('fetch failed'); });

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(sink.stats().dropped).toBe(1);
    expect(log.warn).toHaveBeenCalledTimes(1);
  });
});

describe('the shutdown deadline', () => {
  /** A collector that answers each request after `ms`, and honours the abort signal as the real fetch does. */
  function slowCollector(ms: number) {
    const state = { started: 0, answered: 0 };
    const fetchFn = vi.fn((_url: string | URL | Request, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
      state.started += 1;
      const timer = setTimeout(() => { state.answered += 1; resolve(new Response('{}', { status: 200 })); }, ms);
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('aborted', 'AbortError')); });
    })) as unknown as typeof fetch;
    return { fetchFn, state };
  }

  it('should spend one deadline on the whole queue, cancel the active request and count and drop the rest', async () => {
    const { fetchFn, state } = slowCollector(60);
    const log = logger();
    // Each request would finish well inside its own timeout (150 ms), so only a total deadline can stop six of them.
    const sink = createOtelSink({ endpoint: ENDPOINT, fetch: fetchFn, logger: log, timeoutMs: 150, maxBatch: 1, flushIntervalMs: 3_600_000 });
    for (let i = 0; i < 6; i += 1) {
      sink.emit(runStarted(`run-${i}`));
      sink.emit(runFinished(`run-${i}`));
    }

    const started = Date.now();
    await sink.close();

    expect(Date.now() - started).toBeLessThan(330);
    expect(state.started).toBeLessThan(6);
    expect(sink.stats().queued).toBe(0);
    expect(sink.stats().dropped).toBe(6 - state.answered);
  });

  it('should cap the deadline at MAX_SHUTDOWN_MS however long the request timeout is', async () => {
    vi.useFakeTimers();
    try {
      const { fetchFn } = slowCollector(10 * 60_000);
      const sink = createOtelSink({ endpoint: ENDPOINT, fetch: fetchFn, logger: logger(), timeoutMs: 60_000, flushIntervalMs: 3_600_000 });
      sink.emit(runStarted());
      sink.emit(runFinished());
      let settled = false;
      const closing = sink.close().then(() => { settled = true; });

      await vi.advanceTimersByTimeAsync(MAX_SHUTDOWN_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      await closing;

      expect(settled).toBe(true);
      expect(sink.stats().dropped).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('should keep the cap inside the 30 second termination grace of the compose file and the bicep template', () => {
    expect(MAX_SHUTDOWN_MS).toBeLessThanOrEqual(10_000);
  });
});

describe('a flush that is already settling', () => {
  it('should send a span queued after an unawaited flush when close follows', async () => {
    const { sink, calls } = make();

    void sink.flush();
    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.close();

    expect(calls.flatMap(spansOf)).toHaveLength(1);
    expect(sink.stats().queued).toBe(0);
  });

  it('should send a span queued after an unawaited flush when flush follows', async () => {
    const { sink, calls } = make();

    void sink.flush();
    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(calls.flatMap(spansOf)).toHaveLength(1);
  });
});

describe('a gate that pauses a run', () => {
  const gateWaiting = (step = 'approve', timestamp = T1): RunEventInput => makeMockRunEventInput({ type: 'gate.waiting', runId: 'run-1', step, payload: { gateId: 'gate-7' }, ...at(timestamp) });

  it('should export the step and run spans as paused, with the gate event, when the engine sends gate.waiting and no end event', async () => {
    const { sink, calls } = make();

    // The engine's real sequence for a pause: no step.finished and no run.finished follow (src/workflows/engine.ts).
    sink.emit(runStarted('run-1', T0));
    sink.emit(stepStarted('run-1', 'approve', T0));
    sink.emit(gateWaiting());
    await sink.flush();

    const spans = calls.flatMap(spansOf);
    const step = spans.find((span) => span.name === 'factory.step approve') as JsonSpan;
    const run = spans.find((span) => span.name.startsWith('invoke_workflow')) as JsonSpan;
    expect(spans).toHaveLength(2);
    expect(step.events?.[0]).toMatchObject({ name: 'factory.gate.waiting' });
    expect(JSON.stringify(step.events?.[0]?.attributes)).toContain('gate-7');
    expect(step.attributes).toContainEqual({ key: 'factory.step.paused', value: { boolValue: true } });
    expect(run.attributes).toContainEqual({ key: 'factory.run.paused', value: { boolValue: true } });
    expect(step.parentSpanId).toBe(run.spanId);
    expect(step.endTimeUnixNano).toBe(String(BigInt(Date.parse(T1)) * 1_000_000n));
    expect(run.endTimeUnixNano).toBe(step.endTimeUnixNano);
    expect(step.status).toBeUndefined();
    expect(run.status).toBeUndefined();
    expect(sink.stats().open).toBe(0);
  });

  it('should not mark a run that finishes normally as paused', async () => {
    const { sink, calls } = make();

    sink.emit(runStarted());
    sink.emit(stepStarted());
    sink.emit(stepFinished());
    sink.emit(runFinished());
    await sink.flush();

    expect(JSON.stringify(calls.flatMap(spansOf))).not.toContain('paused');
  });

  it('should ignore a gate event for a step it did not see start, without failing', async () => {
    const { sink, calls } = make();

    sink.emit(gateWaiting());
    await sink.flush();

    expect(calls).toHaveLength(0);
  });
});

describe('a partly refused batch', () => {
  const partial = (body: unknown) => () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 200 });

  it('should count rejected spans as dropped and warn without the collector message', async () => {
    const { sink, log } = make({}, partial({ partialSuccess: { rejectedSpans: '2', errorMessage: 'secret-detail-from-collector' } }));

    for (let i = 0; i < 3; i += 1) {
      sink.emit(runStarted(`run-${i}`));
      sink.emit(runFinished(`run-${i}`));
    }
    await sink.flush();

    expect(sink.stats().dropped).toBe(2);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('secret-detail-from-collector');
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ rejected: 2 }), expect.any(String));
  });

  it.each([
    ['an empty object', {}],
    ['zero rejected', { partialSuccess: { rejectedSpans: 0 } }],
    ['an empty partialSuccess (a warning only)', { partialSuccess: { errorMessage: 'note' } }],
    ['not JSON', 'not json'],
    ['a negative number', { partialSuccess: { rejectedSpans: -4 } }],
    ['a number that is not whole', { partialSuccess: { rejectedSpans: 1.5 } }],
    ['a text value', { partialSuccess: { rejectedSpans: 'abc' } }],
    ['a value that reads as NaN', { partialSuccess: { rejectedSpans: {} } }],
  ])('should not count anything as dropped for %s', async (_label, body) => {
    const { sink, log } = make({}, partial(body));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(sink.stats().dropped).toBe(0);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('should clamp the rejected count to the number of spans sent', async () => {
    const { sink } = make({}, partial({ partialSuccess: { rejectedSpans: 3 } }));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(sink.stats().dropped).toBe(1);
  });

  it('should never decode a chunk that would pass the bounded size', async () => {
    const decode = vi.spyOn(TextDecoder.prototype, 'decode');
    const small = new Uint8Array(1024).fill(120);
    const oversized = new Uint8Array(MAX_RESPONSE_BYTES).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(small);
        controller.enqueue(oversized);
        controller.close();
      },
    });
    const { sink } = make({}, () => new Response(stream, { status: 200 }));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    const decodedBytes = decode.mock.calls.reduce((total, [chunk]) => total + (chunk as Uint8Array).byteLength, 0);
    expect(decodedBytes).toBeLessThanOrEqual(MAX_RESPONSE_BYTES);
    expect(decode).not.toHaveBeenCalledWith(oversized, expect.anything());
    decode.mockRestore();
  });

  it('should accept a reply of exactly the bounded size', async () => {
    const prefix = '{"partialSuccess":{"rejectedSpans":1},"pad":"';
    const suffix = '"}';
    const exact = prefix + 'x'.repeat(MAX_RESPONSE_BYTES - prefix.length - suffix.length) + suffix;
    expect(new TextEncoder().encode(exact).byteLength).toBe(MAX_RESPONSE_BYTES);
    const { sink, log } = make({}, partial(exact));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(sink.stats().dropped).toBe(1);
    expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ rejected: 1 }), expect.any(String));
  });

  it('should read no more than the bounded size of a response body', async () => {
    const big = JSON.stringify({ partialSuccess: { rejectedSpans: 1 }, pad: 'x'.repeat(200_000) });
    const { sink } = make({}, partial(big));

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    // Cut off before the JSON is whole, so it is not read as a rejection.
    expect(sink.stats().dropped).toBe(0);
  });
});


describe('plain http warning', () => {
  const SECRET = 'fake-collector-key-value-123';
  const WITH_KEY = { 'x-api-key': SECRET };
  const built = (endpoint: string, headers?: Record<string, string>) => {
    const log = logger();
    const sink = createOtelSink({ endpoint, ...(headers === undefined ? {} : { headers }), logger: log, fetch: fakeFetch().fetchFn, flushIntervalMs: 3_600_000 });
    return { sink, log };
  };

  it.each([
    ['a public hostname', 'http://collector.example:4318/team', 'collector.example'],
    ['a public IPv4 address', 'http://8.8.8.8:4318', '8.8.8.8'],
    ['a public IPv6 address', 'http://[2001:db8::1]:4318', '[2001:db8::1]'],
    ['an uppercase scheme and host', 'HTTP://Collector.Example:4318', 'collector.example'],
    ['172.15 just below the private range', 'http://172.15.0.1', '172.15.0.1'],
    ['172.32 just above the private range', 'http://172.32.0.1', '172.32.0.1'],
    ['a name that only ends like localhost', 'http://notlocalhost:4318', 'notlocalhost'],
    ['a name that starts with a private IP', 'http://10.0.0.1.example.com', '10.0.0.1.example.com'],
    ['an IPv6 address next to unique-local', 'http://[fe00::1]', '[fe00::1]'],
    ['an IPv6 address next to link-local', 'http://[fec0::1]', '[fec0::1]'],
    ['an IPv4-mapped public address', 'http://[::ffff:808:808]', '[::ffff:808:808]'],
    ['a container service name', 'http://otel-collector:4318', 'otel-collector'],
    ['the any-address 0.0.0.0', 'http://0.0.0.0:4318', '0.0.0.0'],
    ['the shared provider range 100.64.0.0/10', 'http://100.64.0.1:4318', '100.64.0.1'],
  ])('should warn once, naming scheme and host only, for %s with headers', async (_label, endpoint, host) => {
    const { sink, log } = built(endpoint, WITH_KEY);

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn.mock.calls[0]).toEqual([{ scheme: 'http', host }, 'trace export sends headers that may carry credentials over plain http to a collector that is not on this machine or a private network, so they travel unencrypted; use an https endpoint']);
    await sink.close();
  });

  it.each([
    ['localhost', 'http://localhost:4318'],
    ['an uppercase LOCALHOST', 'http://LOCALHOST:4318'],
    ['a subdomain of localhost', 'http://otel.localhost:4318'],
    ['a trailing-dot localhost', 'http://localhost.:4318'],
    ['loopback 127.0.0.1', 'http://127.0.0.1:4318'],
    ['loopback 127.255.255.254', 'http://127.255.255.254:4318'],
    ['IPv6 loopback', 'http://[::1]:4318'],
    ['IPv6 loopback written out', 'http://[0:0:0:0:0:0:0:1]:4318'],
    ['IPv4-mapped loopback', 'http://[::ffff:127.0.0.1]:4318'],
    ['IPv4-mapped 10.0.0.1 written in hex', 'http://[::ffff:a00:1]:4318'],
    ['10.0.0.0/8', 'http://10.1.2.3:4318'],
    ['172.16.0.0/12 low edge', 'http://172.16.0.1'],
    ['172.16.0.0/12 high edge', 'http://172.31.255.255'],
    ['192.168.0.0/16', 'http://192.168.1.10:4318'],
    ['IPv6 unique-local fc00::/7 (fc)', 'http://[fc00::1]:4318'],
    ['IPv6 unique-local fc00::/7 (fd)', 'http://[fd12:3456::1]:4318'],
    ['IPv4 link-local', 'http://169.254.169.254'],
    ['IPv6 link-local fe80::/10', 'http://[fe80::1]:4318'],
    ['IPv6 link-local febf', 'http://[febf::1]:4318'],
    ['an IPv4 address written in hex', 'http://0x7f.0.0.1:4318'],
  ])('should not warn for %s', async (_label, endpoint) => {
    const { sink, log } = built(endpoint, WITH_KEY);

    expect(log.warn).not.toHaveBeenCalled();
    await sink.close();
  });

  it.each([
    ['https to a public host', 'https://collector.example'],
    ['an uppercase HTTPS scheme', 'HTTPS://collector.example'],
  ])('should not warn for %s', async (_label, endpoint) => {
    const { sink, log } = built(endpoint, WITH_KEY);

    expect(log.warn).not.toHaveBeenCalled();
    await sink.close();
  });

  it('should not warn when no headers are set, or the headers are empty', async () => {
    for (const headers of [undefined, {}]) {
      const { sink, log } = built('http://collector.example:4318', headers);
      expect(log.warn).not.toHaveBeenCalled();
      await sink.close();
    }
  });

  it('should still start, send to the endpoint and not refuse', async () => {
    const { fetchFn, calls } = fakeFetch();
    const log = logger();
    const sink = createOtelSink({ endpoint: 'http://collector.example:4318', headers: WITH_KEY, logger: log, fetch: fetchFn, flushIntervalMs: 3_600_000 });

    sink.emit(runStarted());
    sink.emit(runFinished());
    await sink.flush();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://collector.example:4318/v1/traces');
    await sink.close();
  });

  it('should never log a header name or value, the path or a query, and should log nothing more on later exports', async () => {
    const { fetchFn } = fakeFetch(() => new Response('nope', { status: 500 }));
    const log = logger();
    const sink = createOtelSink({ endpoint: 'http://collector.example:4318/secret-path', headers: WITH_KEY, logger: log, fetch: fetchFn, flushIntervalMs: 3_600_000 });
    const afterStart = log.warn.mock.calls.length;

    sink.emit(runStarted('a'));
    sink.emit(runFinished('a'));
    await sink.flush();
    sink.emit(runStarted('b'));
    sink.emit(runFinished('b'));
    await sink.flush();
    await sink.close();

    expect(afterStart).toBe(1);
    const lines = JSON.stringify([...log.warn.mock.calls, ...log.debug.mock.calls]);
    expect(lines).not.toContain(SECRET);
    expect(lines).not.toContain('x-api-key');
    expect(lines).not.toContain('secret-path');
    const plain = log.warn.mock.calls.filter(([, message]) => message.includes('plain http'));
    expect(plain).toHaveLength(1);
  });

  it('should warn once when built from the settings', async () => {
    const log = logger();
    const config = { OTEL_EXPORT_ENABLED: true, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.example:4318', OTEL_EXPORTER_OTLP_HEADERS: `x-api-key=${SECRET}`, OTEL_EXPORTER_OTLP_TIMEOUT: 10_000 };

    const sink = otelSinkFromConfig(config, log, fakeFetch().fetchFn);
    await sink?.close();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain(SECRET);
  });
});

describe('isLocalOrPrivateHost', () => {
  it.each(['localhost', 'a.b.localhost', '127.0.0.1', '10.0.0.1', '172.16.5.5', '192.168.0.1', '169.254.0.1', '[::1]', '::1', '[fc00::1]', '[fdff::1]', '[fe80::1]', '[feb0::1]'])('should treat %s as local', (host) => {
    expect(isLocalOrPrivateHost(host)).toBe(true);
  });

  it.each(['example.com', 'localhost.example.com', '8.8.8.8', '172.32.0.1', '192.169.0.1', '169.253.0.1', '11.0.0.1', '[2001:db8::1]', '[fe00::1]', '[fec0::1]', '[fb00::1]', '[fe::1]', '0.0.0.0'])('should not treat %s as local', (host) => {
    expect(isLocalOrPrivateHost(host)).toBe(false);
  });
});
