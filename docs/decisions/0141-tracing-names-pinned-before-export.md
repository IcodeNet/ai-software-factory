# 0141. Pin the OpenTelemetry generative-AI names, then export them

- **Status:** accepted
- **Date:** 2026-12-20

## Context

Any monitoring tool can show agent runs if the factory uses the OpenTelemetry generative-AI conventions. Those conventions moved to their own repository and are still marked `development`, so names can change. Guessing names would put wrong data into other people's tools.

## Decision

1. **Read first, pin the version.** The names come from `open-telemetry/semantic-conventions-genai` at commit `2c35770e684f65ff2eb5f84328e7360cd824d8d3` (release `v0.1.0`). The commit and release are constants in `src/events/otel-mapping.ts`.
2. **Mapping before exporter.** A pure function turns each run event into a span action. The exporter was a separate, later change (see the amendment below).
3. **Run events map to the in-process invoke span** with operation `invoke_workflow`, as the conventions give for application-defined control flow. Steps use `factory.step <step>` and gates `factory.gate.waiting`, because the conventions define nothing for them. Custom names sit under `factory.`.
4. **Redaction first, named fields only.** The existing redactor runs on the payload, then only the attempt counts, gate id, failure cause and skipped flag are read. Prompts, diffs and file contents are never mapped.
5. **Every event type is mapped or skipped with a reason.** A test fails when a new type has neither.

## Amendment: the exporter

6. **Off by default, and two switches.** `OTEL_EXPORT_ENABLED` must be the lower-case word `true` and `OTEL_EXPORTER_OTLP_ENDPOINT` must be set; otherwise no sink, timer or network call exists. The switch is read strictly, not with the repository's usual `z.stringbool()`: unset, blank and `false` are off, and every other value (`TRUE`, `1`, `yes`, `on`) is rejected at startup, so an old or loosely written value can never start network export. The endpoint holds no query or fragment, because `v1/traces` is added to its path. The setting names are the standard OpenTelemetry exporter names (`OTEL_EXPORTER_OTLP_ENDPOINT`, `_HEADERS`, `_TIMEOUT`). The endpoint is a base address and `v1/traces` is added, as the exporter specification says.
7. **OTLP/HTTP with JSON, built in.** The sink uses Node's built-in `fetch` and adds no dependency. It follows the JSON encoding of the OTLP protocol: hex trace and span ids, integer enums, 64-bit times as decimal strings, lowerCamelCase keys. Binary and gRPC are not offered.
8. **A sink beside the log, never in front of it.** It sits in `fanOutSink` next to the event log (and the cost sink), so it sees the same events and a failure in it cannot stop the log. Redaction runs first, inside the mapping.
9. **Failures are logged and dropped.** No retry: the queue is bounded (2048 finished spans, 1024 open spans, batches of 512, sent every 5 seconds), each request has a timeout, and a failed batch is counted and dropped. Logs carry the status code or error name and the scheme, host and port, never the path, query or headers. The standard allows retry for transient errors; this is a deliberate narrower choice so an outage costs spans, not memory or run time.
10. **Ids are limited.** Workflow names, step names and gate ids are masked, then cut to 100 characters (run ids 200) and reduced to letters, digits and `. _ : - [ ]`, because they are free text to a receiver.
11. **Trace ids come from the run id.** Trace id, run span id and step parent link are worked out from the run id, so spans of one run join up even when sent in different batches or after a restart.
12. **No redirects.** Requests use `redirect: 'error'`, so the body and a custom credential header cannot follow a redirect to another origin.
13. **Shutdown has one deadline.** `close()` spends the request timeout, at most 10 seconds, on the whole queue; the active request is cancelled and the rest is counted and dropped. This fits inside the 30 second termination grace in `docker-compose.yml` and `infra/main.bicep`. A run in flight at shutdown has no span.
14. **A gate pause ends the spans.** The engine emits `gate.waiting` and nothing more for that run id (the resume uses a new one), so the exporter ends the step and run spans there, marked `factory.step.paused` and `factory.run.paused`, without an error status.
15. **Partial success is counted.** A 2xx reply with `partialSuccess.rejectedSpans` above zero adds that number to the dropped count, capped at the number of spans sent, and logs a warning without the collector's message. A reply larger than 64 KiB is discarded whole and nothing in it is counted. There is still no retry.
16. **Plain http with headers that may carry credentials warns, and does not refuse.** When headers are set and the endpoint is `http:` to a host that is not on this machine or a private network (`localhost`, loopback, `10/8`, `172.16/12`, `192.168/16`, `fc00::/7` (private IPv6 addresses, the IPv6 version of `10.x` and `192.168.x`), and link-local addresses, which work only on one network segment, such as `169.254.x.x`), the exporter logs one warning at start-up and still starts. A host name other than `localhost`, or an address outside those ranges, is not known to be private, so it warns: Docker or Kubernetes service names, `0.0.0.0` and `100.64.0.0/10` (shared addresses that internet providers use inside their own networks) all warn, and the fix is an `https:` endpoint. The warning carries the scheme and host only.

Read for this part: `open-telemetry/opentelemetry-proto` at `0373fe874d44dc914aff4d7e9bc1e064d4a10a50` and `open-telemetry/opentelemetry-specification` at `0600e6cfbf0b01174c853d478395bc1a099547fa`.

## Consequences

- No new dependency. With the switch off (the default) nothing is exported and nothing runs.
- With it on, spans can be lost when the collector is down; run behaviour is unchanged.
- A later release of the conventions needs a deliberate bump of the pin and the tests.
- Model-call and tool-call spans wait for run events that carry that data.

## Where it lives in code

- `src/events/otel-mapping.ts`, `src/events/otel-mapping.test.ts`.
- `src/events/otel-sink.ts`, `src/events/otel-headers.ts` and their tests; the settings in `src/config/env.ts`; the composition in `src/gateway/index.ts`.
- `docs/guide/tracing.md`.
