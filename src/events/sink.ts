import type { EventSink, RunEventInput } from '../ports/run-event';

/** For callers that run with the event stream turned off. */
export const noopEventSink: EventSink = { emit: () => undefined };

/** Fans one emit out to several sinks, for example the log plus a test recorder. One failing sink does not stop the others. */
export function fanOutSink(...sinks: EventSink[]): EventSink {
  return {
    emit(event: RunEventInput) {
      for (const sink of sinks) {
        try {
          sink.emit(event);
        } catch {
          // EventSink.emit must never throw into a run; the failing sink owns its own logging.
        }
      }
    },
  };
}
