# 0141. Pin the OpenTelemetry generative-AI names before building the exporter

- **Status:** accepted
- **Date:** 2026-12-20

## Context

Any monitoring tool can show agent runs if the factory uses the OpenTelemetry generative-AI conventions. Those conventions moved to their own repository and are still marked `development`, so names can change. Guessing names would put wrong data into other people's tools.

## Decision

1. **Read first, pin the version.** The names come from `open-telemetry/semantic-conventions-genai` at commit `2c35770e684f65ff2eb5f84328e7360cd824d8d3` (release `v0.1.0`). The commit and release are constants in `src/events/otel-mapping.ts`.
2. **Mapping before exporter.** A pure function turns each run event into a span action. The exporter is a separate, later change.
3. **Run events map to the in-process invoke span** with operation `invoke_workflow`, as the conventions give for application-defined control flow. Steps use `factory.step <step>` and gates `factory.gate.waiting`, because the conventions define nothing for them. Custom names sit under `factory.`.
4. **Redaction first, named fields only.** The existing redactor runs on the payload, then only the attempt counts, gate id, failure cause and skipped flag are read. Prompts, diffs and file contents are never mapped.
5. **Every event type is mapped or skipped with a reason.** A test fails when a new type has neither.

## Consequences

- No new dependency and no behaviour change: nothing is exported.
- A later release of the conventions needs a deliberate bump of the pin and the tests.
- Model-call and tool-call spans wait for run events that carry that data.

## Where it lives in code

- `src/events/otel-mapping.ts`, `src/events/otel-mapping.test.ts`.
- `docs/guide/tracing.md`.
