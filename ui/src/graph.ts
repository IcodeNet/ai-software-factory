import { z } from 'zod';

/** The browser's own copy of the run event shape; the server package is not importable from the bundle. */
export const runEventSchema = z.object({
  seq: z.number(),
  id: z.string(),
  type: z.enum(['run.started', 'step.started', 'step.finished', 'step.failed', 'gate.waiting', 'run.finished']),
  runId: z.string(),
  workflow: z.string(),
  step: z.string().optional(),
  outcome: z.enum(['succeeded', 'failed', 'cancelled']).optional(),
  timestamp: z.string(),
  payload: z.record(z.string(), z.unknown()),
});

export type RunEvent = z.infer<typeof runEventSchema>;

export type StepState = 'pending' | 'running' | 'finished' | 'failed' | 'waiting';

export type StepNode = {
  id: string;
  label: string;
  state: StepState;
  /** Last payload for the step, rendered as plain text only. */
  payload: string;
};

export interface StepEdge {
  id: string;
  source: string;
  target: string;
}

export interface RunGraph {
  workflow: string | undefined;
  outcome: 'succeeded' | 'failed' | 'cancelled' | undefined;
  nodes: StepNode[];
  edges: StepEdge[];
}

const STATE_BY_TYPE: Partial<Record<RunEvent['type'], StepState>> = {
  'step.started': 'running',
  'step.finished': 'finished',
  'step.failed': 'failed',
  'gate.waiting': 'waiting',
};

/** Builds the step graph from events in seq order. Steps appear in first-seen order and chain in that order. */
export function buildGraph(events: readonly RunEvent[]): RunGraph {
  const sorted = [...events].sort((left, right) => left.seq - right.seq);
  const nodes: StepNode[] = [];
  const index = new Map<string, number>();
  let workflow: string | undefined;
  let outcome: RunGraph['outcome'];
  for (const event of sorted) {
    workflow ??= event.workflow;
    if (event.type === 'run.finished') outcome = event.outcome;
    const state = STATE_BY_TYPE[event.type];
    if (event.step === undefined || state === undefined) continue;
    const position = index.get(event.step);
    const payload = Object.keys(event.payload).length === 0 ? '' : JSON.stringify(event.payload, null, 2);
    if (position === undefined) {
      index.set(event.step, nodes.length);
      nodes.push({ id: event.step, label: event.step, state, payload });
    } else {
      const existing = nodes[position];
      if (existing !== undefined) nodes[position] = { ...existing, state, payload: payload === '' ? existing.payload : payload };
    }
  }
  const edges: StepEdge[] = [];
  for (let i = 1; i < nodes.length; i += 1) {
    const source = nodes[i - 1];
    const target = nodes[i];
    if (source !== undefined && target !== undefined) edges.push({ id: `${source.id}->${target.id}`, source: source.id, target: target.id });
  }
  return { workflow, outcome, nodes, edges };
}

export interface StateStyle {
  colour: string;
  icon: string;
  text: string;
}

/** Colour is paired with an icon and a word, so state is readable without colour vision. */
export const STATE_STYLES: Record<StepState, StateStyle> = {
  pending: { colour: '#6b7280', icon: '○', text: 'pending' },
  running: { colour: '#2563eb', icon: '▶', text: 'running' },
  finished: { colour: '#16a34a', icon: '✓', text: 'finished' },
  failed: { colour: '#dc2626', icon: '✕', text: 'failed' },
  waiting: { colour: '#d97706', icon: '⏸', text: 'waiting for gate' },
};

export function stateStyle(state: StepState): StateStyle {
  return STATE_STYLES[state];
}
