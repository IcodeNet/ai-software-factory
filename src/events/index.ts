/** Run events: emit through an EventSink, store in SQLite, read through the read-only HTTP stream. */
export { createEventsRouter, formatSseFrame, type EventsRouterOptions } from './http';
export { redactPayload, redactText, REDACTED } from './redact';
export { fanOutSink, noopEventSink } from './sink';
export { SqliteEventLog, type EventLogOptions } from './sqlite-event-log';
export { createOtelSink, otelSinkFromConfig, type OtelSink } from './otel-sink';
