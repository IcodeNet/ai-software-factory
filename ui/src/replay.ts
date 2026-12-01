import type { RunEvent } from './graph';

/** Events of one run in the order they happened. The server sends them in order, but a live stream can interleave. */
export function orderedEvents(events: readonly RunEvent[], runId: string): RunEvent[] {
  return events.filter((event) => event.runId === runId).sort((left, right) => left.seq - right.seq);
}

/** Position 0 is "before anything happened"; position N is "after the Nth event". A position outside the run is pulled back inside. */
export function clampPosition(position: number, total: number): number {
  if (!Number.isFinite(position)) return total;
  return Math.min(Math.max(Math.trunc(position), 0), total);
}

/** The events that had happened by this position. */
export function eventsUpTo(events: readonly RunEvent[], position: number): RunEvent[] {
  return events.slice(0, clampPosition(position, events.length));
}

const TYPE_TEXT: Record<RunEvent['type'], string> = {
  'run.started': 'The run started',
  'step.started': 'started',
  'step.finished': 'finished',
  'step.failed': 'failed',
  'gate.waiting': 'is waiting for a person',
  'run.finished': 'The run ended',
};

/** One plain line for an event, for the caption under the slider. */
export function describeEvent(event: RunEvent): string {
  if (event.type === 'run.started') return TYPE_TEXT[event.type];
  if (event.type === 'run.finished') return `${TYPE_TEXT[event.type]}: ${event.outcome ?? 'unknown'}`;
  return `Step ${event.step ?? '?'} ${TYPE_TEXT[event.type]}`;
}

/** Time since the first event, like "+2.5 s", so a slow step stands out. Never negative, and "+0.0 s" when the clock is unreadable. */
export function elapsedText(first: RunEvent | undefined, current: RunEvent | undefined): string {
  if (first === undefined || current === undefined) return '+0.0 s';
  const start = Date.parse(first.timestamp);
  const now = Date.parse(current.timestamp);
  if (Number.isNaN(start) || Number.isNaN(now)) return '+0.0 s';
  return `+${(Math.max(now - start, 0) / 1000).toFixed(1)} s`;
}

/** The caption for a position: what happened and how long after the start, or a note for position 0. */
export function captionFor(events: readonly RunEvent[], position: number): string {
  const at = clampPosition(position, events.length);
  if (events.length === 0) return 'No events to replay.';
  if (at === 0) return 'Before the run started.';
  const event = events[at - 1];
  return `${at} of ${events.length} · ${elapsedText(events[0], event)} · ${event === undefined ? '' : describeEvent(event)}`;
}
