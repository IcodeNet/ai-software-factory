# Tracing export

Names and attributes the factory will use to show its runs in any monitoring tool that reads OpenTelemetry (an open standard for traces).

## What it is for

A person running the factory should be able to see a run as a trace in the monitoring tool they already use. This page records the first half of that work: how each run event is named, and which version of the standard those names come from. The exporter that sends the data is not built yet, so nothing is sent today.

## How to turn it on

You cannot yet. Export is off and not built; there is no setting for it. The next pull request adds a sink (a receiver of run events) that stays off unless you switch it on.

## What happens, step by step

1. The mapping in `src/events/otel-mapping.ts` takes one run event and returns the span action an exporter should take. It is a pure function: it sends nothing and keeps nothing.
2. The payload goes through the factory's redactor first. Only named fields are read: the attempt count, the attempt limit, the gate id, the failure cause and the skipped flag. Prompts, diffs, file contents and anything else in a payload are never read.
3. Run events become spans (a span is one timed piece of work in a trace):
   - `run.started` opens a span named `invoke_workflow <workflow>`, with `gen_ai.operation.name` and `gen_ai.agent.name`. `run.finished` closes it; a failed or cancelled run gets an error status and `error.type`.
   - `step.started` opens a span named `factory.step <step>`. `step.finished` closes it. `step.failed` closes it with an error status and `error.type` (`cancelled`, `idle_timeout`, `blocked`, `failed`, or `_OTHER`).
   - `gate.waiting` adds an event named `factory.gate.waiting` to the step span.
4. Names that start `factory.` are the factory's own, because the standard has no span for a plain workflow step. Names that start `gen_ai.` or are `error.type` come from the standard.

Model-call and tool-call spans (`gen_ai.client.inference`, `gen_ai.execute_tool` in the standard) are not mapped, because the factory's run events do not carry model calls, tool calls or costs today. Those need new events first.

## Which version

The names were read from the OpenTelemetry generative-AI conventions, repository `open-telemetry/semantic-conventions-genai`, commit `2c35770e684f65ff2eb5f84328e7360cd824d8d3` (19 December 2026), release `v0.1.0`, which depends on semantic-conventions v1.45.0. The three attribute names used are listed in the mapping module with their status: `gen_ai.operation.name` and `gen_ai.agent.name` are `development` (experimental, so they may be renamed), and `error.type` is `stable`. The whole generative-AI section is still `development`.

## Where you see the result

Nowhere yet. The tests in `src/events/otel-mapping.test.ts` show every mapping.

## How to turn it off

Nothing to turn off: nothing runs.

## Settings

None yet. Part 2 adds the switch, off by default.

Technical record: ADR 0141, linked as `../decisions/0141-tracing-names-pinned-before-export.md`.
