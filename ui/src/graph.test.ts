import { describe, expect, it } from 'vitest';
import { buildGraph, stateStyle, type RunEvent } from './graph';

function event(seq: number, type: RunEvent['type'], step?: string, outcome?: RunEvent['outcome']): RunEvent {
  return { seq, id: `e${seq}`, type, runId: 'run-1', workflow: 'ticket-to-pr', timestamp: '2026-01-01T00:00:00.000Z', payload: {}, ...(step === undefined ? {} : { step }), ...(outcome === undefined ? {} : { outcome }) };
}

describe('buildGraph', () => {
  it('should order nodes by first appearance when steps arrive out of seq order', () => {
    const graph = buildGraph([event(3, 'step.started', 'review'), event(1, 'run.started'), event(2, 'step.started', 'plan')]);
    expect(graph.nodes.map((node) => node.id)).toEqual(['plan', 'review']);
    expect(graph.edges).toEqual([{ id: 'plan->review', source: 'plan', target: 'review' }]);
  });

  it('should mark a step finished when step.finished follows step.started', () => {
    const graph = buildGraph([event(1, 'step.started', 'plan'), event(2, 'step.finished', 'plan')]);
    expect(graph.nodes[0]?.state).toBe('finished');
  });

  it('should mark a step waiting when gate.waiting is the latest event', () => {
    const graph = buildGraph([event(1, 'step.started', 'approve'), event(2, 'gate.waiting', 'approve')]);
    expect(graph.nodes[0]?.state).toBe('waiting');
  });

  it('should expose the outcome when run.finished is present', () => {
    const graph = buildGraph([event(1, 'run.started'), event(2, 'run.finished', undefined, 'failed')]);
    expect(graph.outcome).toBe('failed');
    expect(graph.workflow).toBe('ticket-to-pr');
  });

  it('should render payload as pretty JSON text when a step carries one', () => {
    const started = { ...event(1, 'step.started', 'plan'), payload: { files: 2 } };
    expect(buildGraph([started]).nodes[0]?.payload).toBe('{\n  "files": 2\n}');
  });
});

describe('stateStyle', () => {
  it('should pair red with a cross and the word failed when the step failed', () => {
    expect(stateStyle('failed')).toEqual({ colour: '#dc2626', icon: '✕', text: 'failed' });
  });
});
