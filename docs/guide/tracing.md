# Tracing export

Names and attributes the factory will use to show its runs in any monitoring tool that reads OpenTelemetry (an open standard for traces).

## What it is for

A person running the factory should be able to see a run as a trace in the monitoring tool they already use. The factory can send each run's progress to any tool that reads OpenTelemetry (an open standard for traces) over OTLP/HTTP (the standard's way of sending data over a web request). It is off unless you turn it on, and nothing is sent until you do.

## How to turn it on

Set two settings, then restart the gateway:

```sh
OTEL_EXPORT_ENABLED=true
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
```

- `OTEL_EXPORT_ENABLED` turns export on only when it is the lower-case word `true`. Leaving it out, leaving it blank or setting `false` keeps export off. Any other value, including `TRUE`, `1`, `yes` and `on`, stops the gateway at startup with a message, so a switch someone meant as "off" or "on" is never guessed at.
- `OTEL_EXPORTER_OTLP_ENDPOINT` is the base address of a collector (a receiver such as the OpenTelemetry Collector, or your monitoring tool's own OTLP address). The factory adds `v1/traces` to it, as the standard says, so `http://localhost:4318` is posted to `http://localhost:4318/v1/traces`, and an address with a path such as `https://otel.example.com/team` is posted to `https://otel.example.com/team/v1/traces`. It must start with `http://` or `https://` and must not hold a user name, a password, a query (`?key=...`) or a fragment (`#...`); put a key in `OTEL_EXPORTER_OTLP_HEADERS` instead. The factory does not follow redirects: a collector address that answers with a redirect fails the request and its spans are dropped, so the trace body and your headers can only ever reach the address you set. If export is on and the endpoint is blank, the factory logs one warning and stays off.
- `OTEL_EXPORTER_OTLP_HEADERS` (optional) holds extra request headers, such as an access key, as `name=value` pairs separated by commas: `x-api-key=abc123,x-team=docs`. Treat it as a secret. It is sent with each request and is never logged or printed. Use an `https://` endpoint unless the collector is on the same machine or a private network, because over plain `http://` the headers travel unencrypted. If headers are set and the endpoint is `http://` to a host that is not on this machine or a private network, the gateway logs one warning at start-up and still starts. The warning names only the scheme and the host, never a header name or value, a path or a query. "On this machine or a private network" means `localhost` and `*.localhost`, loopback (`127.0.0.0/8`, `::1`), the private ranges `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` and `fc00::/7` (private IPv6 addresses, the IPv6 version of `10.x` and `192.168.x`), and link-local addresses (addresses that work only on one network segment, such as `169.254.x.x`; in full, `169.254.0.0/16` and `fe80::/10`). A host name other than `localhost`, or an address outside those ranges, is not known to be private, so it gets the warning. That includes Docker or Kubernetes service names such as `otel-collector`, and also `0.0.0.0` and `100.64.0.0/10` (shared addresses that internet providers use inside their own networks). The fix in each case is an `https://` endpoint. Values may be percent-encoded, and each decoded value must be plain text a web request can carry (no characters beyond Latin-1, no line breaks); otherwise the gateway stops at startup, without printing the value.
- `OTEL_EXPORTER_OTLP_TIMEOUT` (optional, `10000`) is how many milliseconds one request may take, from 100 to 60000.

The setting names are the standard ones used by every OpenTelemetry exporter. The factory sends JSON only (`Content-Type: application/json`); it does not send the binary form or use gRPC.

## What happens, step by step

1. The mapping in `src/events/otel-mapping.ts` takes one run event and returns the span action an exporter should take. It is a pure function: it sends nothing and keeps nothing.
2. The payload goes through the factory's redactor first. Only named fields are read: the attempt count, the attempt limit, the gate id, the failure cause and the skipped flag. Prompts, diffs, file contents and anything else in a payload are never read.
3. Run events become spans (a span is one timed piece of work in a trace):
   - `run.started` opens a span named `invoke_workflow <workflow>`, with `gen_ai.operation.name` and `gen_ai.agent.name`. `run.finished` closes it; a failed or cancelled run gets an error status and `error.type`.
   - `step.started` opens a span named `factory.step <step>`. `step.finished` closes it. `step.failed` closes it with an error status and `error.type`.
   - `gate.waiting` adds an event named `factory.gate.waiting` to the step span, then ends the step span and the run span, each marked paused (see "A run that waits for a person" below).
4. Names that start `factory.` are the factory's own, because the standard has no span for a plain workflow step. Names that start `gen_ai.` or are `error.type` come from the standard.
5. The exporter in `src/events/otel-sink.ts` keeps each span open until its end event arrives, then queues it. Every run has one trace id and one run span; each step span points at the run span as its parent. Ids are worked out from the run id, so the same run always has the same trace. Times are sent in nanoseconds since 1970, as decimal text, which is how OTLP JSON writes 64-bit numbers.
6. Every 5 seconds, or when 512 spans are waiting, the queue is sent as one request.

### A run that waits for a person

When a step reaches a human gate, the workflow engine emits `gate.waiting` and stops: it sends no `step.finished` and no `run.finished` for that run. After a person approves, the rest of the workflow runs under a new run id, so it never ends the original spans. To make sure the gate event reaches your monitoring tool, the exporter ends the open step span and the open run span at `gate.waiting`, with the gate event on the step span and the attributes `factory.step.paused=true` and `factory.run.paused=true`. Neither span has an error status: a paused run is waiting, not failed. The resumed part of the run is a separate trace with its own run id; the gate id on the pause event is how you match the two.

### The `error.type` values

| Where | Value | Meaning |
| --- | --- | --- |
| A step span | `cancelled` | The step was stopped on request before it finished. |
| A step span | `idle_timeout` | The agent made no progress for too long. |
| A step span | `blocked` | A rule or check refused to let the step go on, so it needs a person. |
| A step span | `failed` | The step failed. |
| A step span | `_OTHER` | The engine gave a cause the factory does not know. `_OTHER` is the standard's catch-all. |
| A run span | `failed` | The run ended as failed. A run that succeeds has no `error.type`. |
| A run span | `cancelled` | The run ended as cancelled. |

### What is never sent

- Prompts, model answers, diffs, file contents, ticket text, tokens, keys, email addresses and anything else in an event payload other than the five named fields above.
- Any name or id that holds a secret: those are masked by the redactor first. Workflow names, step names and gate ids are then cut to 100 characters (run ids to 200), and every character other than letters, digits and `. _ : - [ ]` becomes `_`, so a path or a sentence put in an id cannot be sent as it is.
- The headers you configure. They are used for the request only. They are not in the body and not in any log line.
- The path or query of your endpoint. Logs name only the scheme, host and port.

### If something goes wrong

Export can never stop or slow a run. `emit` only puts a span in a queue.

- If the collector is down, slow, or answers with an error, the factory logs one warning (the status code or the error name, the address, and how many spans were dropped) and drops that batch. It does not retry, so a long outage loses spans for that time but never holds memory or work.
- A request that takes longer than `OTEL_EXPORTER_OTLP_TIMEOUT` is abandoned.
- The queue holds at most 2048 finished spans. When it is full, new spans are dropped and one warning is logged until it drains. At most 1024 spans are held open at once; if runs never finish, the oldest are dropped.
- If the collector accepts a request but reports that it rejected some spans (OTLP's `partialSuccess.rejectedSpans`), the factory adds that number to the dropped count, capped at the number of spans in that request, and logs one warning with the number. It never logs the collector's own message and does not retry. The reply is read inside the request timeout. A reply larger than 64 KiB is discarded whole and nothing in it is counted.
- On a normal shutdown the factory sends what is queued, for one total deadline: `OTEL_EXPORTER_OTLP_TIMEOUT`, but never more than 10 seconds, for all batches together. If the deadline passes, the request in progress is cancelled and the spans still queued are counted as dropped. This keeps the exporter inside the 30 seconds that `docker-compose.yml` and `infra/main.bicep` give a stopping gateway, so a slow collector cannot hold up closing the event log and memory.
- A run still in flight at shutdown has no span: a span is sent only when it ends (or pauses), so a run that has started and not finished when the gateway stops is not exported.

Model-call and tool-call spans (`gen_ai.client.inference`, `gen_ai.execute_tool` in the standard) are not mapped, because the factory's run events do not carry model calls, tool calls or costs today. Those need new events first.

## Which version

The names were read from the OpenTelemetry generative-AI conventions, repository `open-telemetry/semantic-conventions-genai`, commit `2c35770e684f65ff2eb5f84328e7360cd824d8d3` (19 December 2026), release `v0.1.0`. The release notes name semantic-conventions v1.45.0; the pinned commit's `model/manifest.yaml` depends on v1.46.0, which is the number recorded in the code. The three attribute names used are listed in the mapping module with their status: `gen_ai.operation.name` and `gen_ai.agent.name` are `development` (experimental, so they may be renamed), and `error.type` is `stable`. The whole generative-AI section is still `development`.

The request format was read from the OTLP protocol (`open-telemetry/opentelemetry-proto`, commit `0373fe874d44dc914aff4d7e9bc1e064d4a10a50`, `docs/specification.md` under "JSON Protobuf Encoding" and `opentelemetry/proto/trace/v1/trace.proto`) and the exporter settings (`open-telemetry/opentelemetry-specification`, commit `0600e6cfbf0b01174c853d478395bc1a099547fa`, `specification/protocol/exporter.md`).

## Where you see the result

In your monitoring tool, as one trace per run: a run span with a span for each step under it, and a `factory.gate.waiting` event where a step paused for a person. The tests in `src/events/otel-mapping.test.ts` show every mapping and the tests in `src/events/otel-sink.test.ts` show the request.

## How to turn it off

Set `OTEL_EXPORT_ENABLED=false` or remove it, and restart the gateway. Nothing is sent and no timer runs. The endpoint and headers are then ignored.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `OTEL_EXPORT_ENABLED` | `false` | Only the lower-case word `true` sends anything; blank and `false` are off; any other value stops the gateway at startup. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | not set | Base address of the collector; `v1/traces` is added to its path. No query or fragment. Needed for export to start. |
| `OTEL_EXPORTER_OTLP_HEADERS` | not set | Extra headers, `name=value` pairs separated by commas. A secret. |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | `10000` | Milliseconds one request may take (100 to 60000). Also the total shutdown deadline, capped at 10 seconds. |

Technical record: ADR 0141, linked as `../decisions/0141-tracing-names-pinned-before-export.md`.
