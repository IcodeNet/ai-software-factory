export const STOP_MODES = ['drain', 'force'] as const;
export type StopMode = (typeof STOP_MODES)[number];

export interface StopRequest {
  mode: StopMode;
  who: string;
}

/** What the engine holds for one run. */
export interface RunHandle {
  /** The stop a person asked for, if any. The first request wins; a later `force` may only upgrade a `drain`. */
  requested: () => StopRequest | undefined;
  /** Aborted when a `force` stop is requested, so the running step can kill its child process. */
  forceSignal: AbortSignal;
  /** Called by the engine when the run ends, however it ends. */
  release: () => void;
  /** Takes the steering notes sent since the last call; each note is handed out once. */
  takeSteering: () => SteeringNote[];
  /** Records that the run just showed progress (agent output, a finished call). */
  beat: () => void;
}

/** A person's note to a running ticket, added to its next repair prompt. */
export interface SteeringNote {
  who: string;
  text: string;
}

/** Notes waiting per run, and characters per note; a long talk with a running agent belongs in a new ticket. */
export const STEERING_LIMIT = 5;
export const STEERING_CHARS = 1000;

export type SteerAnswer = 'queued' | 'too_many' | 'unknown_run';

export type StopAnswer = 'stopping' | 'upgraded' | 'already_requested' | 'unknown_run';

interface LiveRun {
  request?: StopRequest;
  force: AbortController;
  steering: SteeringNote[];
  lastBeat: number;
}

/** Knows which runs are alive right now, so a person can ask one of them to stop. Memory only: a restart has no live runs. */
export class RunRegistry {
  private readonly live = new Map<string, LiveRun>();

  constructor(private readonly now: () => number = Date.now) {}

  register(runId: string): RunHandle {
    const entry: LiveRun = { force: new AbortController(), steering: [], lastBeat: this.now() };
    this.live.set(runId, entry);
    return {
      requested: () => entry.request,
      forceSignal: entry.force.signal,
      release: () => {
        this.live.delete(runId);
      },
      takeSteering: () => entry.steering.splice(0),
      beat: () => {
        entry.lastBeat = this.now();
      },
    };
  }

  stop(runId: string, request: StopRequest): StopAnswer {
    const entry = this.live.get(runId);
    if (entry === undefined) return 'unknown_run';
    if (entry.request === undefined) {
      entry.request = request;
      if (request.mode === 'force') entry.force.abort();
      return 'stopping';
    }
    if (entry.request.mode === 'drain' && request.mode === 'force') {
      entry.request = { mode: 'force', who: entry.request.who };
      entry.force.abort();
      return 'upgraded';
    }
    return 'already_requested';
  }

  steer(runId: string, note: SteeringNote): SteerAnswer {
    const entry = this.live.get(runId);
    if (entry === undefined) return 'unknown_run';
    if (entry.steering.length >= STEERING_LIMIT) return 'too_many';
    entry.steering.push({ who: note.who, text: note.text.slice(0, STEERING_CHARS) });
    return 'queued';
  }

  /** When each live run last showed progress, keyed by run id; a person reads a long silence as a stuck agent. */
  lastProgress(): { runId: string; at: string }[] {
    return [...this.live.entries()].map(([runId, entry]) => ({ runId, at: new Date(entry.lastBeat).toISOString() }));
  }

  /** Ids of the runs alive now, oldest first. */
  runIds(): string[] {
    return [...this.live.keys()];
  }
}
