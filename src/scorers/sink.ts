import type { Config } from '../config/env';
import type { EventSink, RunEventInput } from '../ports/run-event';
import { type ScoredEvent, type ScorerId, scoreRun } from './scorers';

export interface ScoringOptions {
  enabled: readonly ScorerId[];
  /** Share of runs graded, 0 to 1; decided once when the run starts. */
  sampleRate: number;
  threshold: number;
  /** 0 to below 1; injected so tests and the benchmark are repeatable. */
  random?: () => number;
  /** Most runs kept in memory at once; the oldest is dropped ungraded when a new run starts. */
  maxOpenRuns?: number;
}

const MAX_OPEN_RUNS = 1000;

/**
 * Wraps the run-event sink like the cost sink does: it keeps the counts and labels of each sampled run's events and,
 * on `run.finished`, adds the grades as `payload.scores`. A run that pauses at a gate is dropped, because it has not
 * finished, and at most `maxOpenRuns` runs are kept so a run that crashed cannot stay in memory. Grading never throws into a run.
 */
export function withScoringSink(inner: EventSink, options: ScoringOptions): EventSink {
  const random = options.random ?? Math.random;
  const maxOpenRuns = options.maxOpenRuns ?? MAX_OPEN_RUNS;
  const runs = new Map<string, ScoredEvent[]>();
  return {
    emit(event: RunEventInput) {
      if (event.type === 'run.started' && random() < options.sampleRate) {
        // A run that crashed never sends run.finished; without a cap it would stay here until restart.
        const oldest = runs.size >= maxOpenRuns ? runs.keys().next().value : undefined;
        if (oldest !== undefined) runs.delete(oldest);
        runs.set(event.runId, []);
      }
      const kept = runs.get(event.runId);
      if (kept === undefined) return inner.emit(event);
      if (event.type === 'gate.waiting') runs.delete(event.runId);
      if (event.type !== 'run.finished') {
        kept.push({ type: event.type, ...(event.step === undefined ? {} : { step: event.step }), ...(event.payload === undefined ? {} : { payload: event.payload }) });
        return inner.emit(event);
      }
      runs.delete(event.runId);
      let scores: ReturnType<typeof scoreRun> = [];
      try {
        scores = scoreRun(kept, options.enabled, options.threshold);
      } catch {
        // A scorer bug must not lose the run's last event.
      }
      inner.emit(scores.length === 0 ? event : { ...event, payload: { ...event.payload, scores } });
    },
  };
}

/** The sink wrapper for these settings; off (the sink unchanged) when no scorer is enabled. */
export function scoringFor(config: Pick<Config, 'SCORERS_ENABLED' | 'SCORERS_SAMPLE_RATE' | 'SCORERS_THRESHOLD'>, random?: () => number): (sink: EventSink) => EventSink {
  if (config.SCORERS_ENABLED.length === 0) return (sink) => sink;
  return (sink) => withScoringSink(sink, { enabled: config.SCORERS_ENABLED, sampleRate: config.SCORERS_SAMPLE_RATE, threshold: config.SCORERS_THRESHOLD, ...(random === undefined ? {} : { random }) });
}
