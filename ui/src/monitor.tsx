import { Issue } from './fix-popup';
import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { apiRequest, openStream } from './api';
import { runsFromResponse, type RunSummary } from './runs';
import { captionFor, clampPosition, eventsUpTo, orderedEvents } from './replay';
import { buildGraph, runEventSchema, stateStyle, type RunEvent, type StepNode } from './graph';
import { backoffMs, SseParser } from './sse';

interface RunDetail {
  summary: RunSummary;
  events: RunEvent[];
}

interface Banner {
  text: string;
  fix?: string;
}

type StepNodeType = Node<StepNode, 'step'>;

function StepFlowNode({ data }: NodeProps<StepNodeType>): ReactElement {
  const style = stateStyle(data.state);
  return (
    <div className={`step step-${data.state}`} style={{ borderColor: style.colour }} aria-label={`${data.label}: ${style.text}`}>
      <Handle type="target" position={Position.Left} />
      <strong>{data.label}</strong>
      <div className="state" style={{ color: style.colour }}>
        {style.icon} {style.text}
      </div>
      {data.payload !== '' && <pre className="payload">{data.payload}</pre>}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

const NODE_TYPES = { step: StepFlowNode };

export function MonitorPage(): ReactElement {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selected, setSelected] = useState<string | undefined>();
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [banner, setBanner] = useState<Banner | undefined>();
  const [replayAt, setReplayAt] = useState<number | undefined>();
  const [live, setLive] = useState<'connecting' | 'live' | 'retrying' | 'off'>('connecting');
  const lastSeq = useRef<string | undefined>(undefined);

  useEffect(() => {
    const refresh = async (): Promise<void> => {
      const result = await apiRequest<unknown>('GET', '/api/monitor/runs');
      if (result.ok) {
        const list = runsFromResponse(result.data);
        setRuns(list);
        if (list.length > 0) setSelected((current) => current ?? list[0]?.runId);
      } else if (result.error.status === 503) setBanner({ text: result.error.error, ...(result.error.fix === undefined ? {} : { fix: result.error.fix }) });
      else setBanner({ text: `Run list unavailable: ${result.error.error}`, ...(result.error.fix === undefined ? {} : { fix: result.error.fix }) });
    };
    void refresh();
  }, []);

  useEffect(() => {
    setReplayAt(undefined);
    if (selected === undefined) return;
    let cancelled = false;
    void apiRequest<RunDetail>('GET', `/api/monitor/runs/${encodeURIComponent(selected)}`).then((result) => {
      if (cancelled) return;
      if (result.ok) setEvents(result.data.events);
      else setBanner({ text: `Run ${selected}: ${result.error.error}` });
    });
    return () => {
      cancelled = true;
    };
  }, [selected]);

  useEffect(() => {
    const controller = new AbortController();
    let attempt = 0;
    const onEvent = (raw: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      const checked = runEventSchema.safeParse(parsed);
      if (!checked.success) return;
      const event = checked.data;
      lastSeq.current = String(event.seq);
      setRuns((current) => touchRun(current, event));
      setEvents((current) => (current.some((item) => item.runId !== event.runId) || current.length === 0 ? current : [...current, event]));
      setSelected((current) => current ?? event.runId);
    };
    const connect = async (): Promise<void> => {
      while (!controller.signal.aborted) {
        setLive(attempt === 0 ? 'connecting' : 'retrying');
        try {
          const response = await openStream('/api/monitor/events', lastSeq.current, controller.signal);
          if (response.status === 503) {
            const body = (await response.json()) as { error?: string; fix?: string };
            setBanner({ text: body.error ?? 'read token not set', ...(body.fix === undefined ? {} : { fix: body.fix }) });
            setLive('off');
            return;
          }
          if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`);
          setLive('live');
          setBanner(undefined);
          attempt = 0;
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          const parser = new SseParser();
          for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            for (const frame of parser.push(decoder.decode(value, { stream: true }))) onEvent(frame.data);
          }
        } catch {
          if (controller.signal.aborted) return;
        }
        attempt += 1;
        await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
      }
    };
    void connect();
    return () => controller.abort();
  }, []);

  const runEvents = useMemo(() => (selected === undefined ? [] : orderedEvents(events, selected)), [events, selected]);
  const position = replayAt === undefined ? runEvents.length : clampPosition(replayAt, runEvents.length);
  const replaying = replayAt !== undefined && position < runEvents.length;
  const graph = useMemo(() => buildGraph(eventsUpTo(runEvents, position)), [runEvents, position]);
  const nodes: StepNodeType[] = graph.nodes.map((node, index) => ({ id: node.id, type: 'step', position: { x: index * 240, y: 0 }, data: node }));
  const edges: Edge[] = graph.edges.map((edge) => ({ ...edge, animated: false }));
  const outcomeStyle = graph.outcome === undefined ? undefined : stateStyle(graph.outcome === 'succeeded' ? 'finished' : 'failed');

  return (
    <section aria-labelledby="monitor-heading" className="monitor">
      <h2 id="monitor-heading">Monitor</h2>
      {banner !== undefined && (
        <div role="alert" className="banner">
          <Issue message={banner.text} fix={banner.fix} />
        </div>
      )}
      <div className="monitor-body">
        <nav aria-label="runs" className="runs">
          <p role="status">
            Stream: {live === 'live' ? '● live' : live === 'retrying' ? '↻ reconnecting' : live === 'off' ? '○ off' : '… connecting'}
          </p>
          {runs.length === 0 && <p>No runs yet.</p>}
          <ul>
            {runs.map((run) => (
              <li key={run.runId}>
                <button type="button" aria-pressed={run.runId === selected} onClick={() => setSelected(run.runId)}>
                  <code>{run.runId}</code>
                  <br />
                  <small>
                    {run.workflow} · {run.status} · {run.eventCount} events
                  </small>
                </button>
              </li>
            ))}
          </ul>
        </nav>
        <div className="graph">
          <div className="chips">
            {selected !== undefined && <span className="chip">run {selected}</span>}
            {graph.workflow !== undefined && <span className="chip">{graph.workflow}</span>}
            {graph.outcome !== undefined && outcomeStyle !== undefined && (
              <span className="chip" style={{ borderColor: outcomeStyle.colour, color: outcomeStyle.colour }}>
                {outcomeStyle.icon} {graph.outcome}
              </span>
            )}
          </div>
          {selected !== undefined && runEvents.length > 0 && (
            <div className="replay" role="group" aria-label="replay">
              <label htmlFor="replay-slider">Replay</label>
              <input id="replay-slider" type="range" min={0} max={runEvents.length} step={1} value={position} onChange={(event) => setReplayAt(Number(event.target.value))} aria-valuetext={captionFor(runEvents, position)} />
              <button type="button" disabled={!replaying} onClick={() => setReplayAt(undefined)}>
                Back to live
              </button>
              <span role="status" className="count">
                {captionFor(runEvents, position)}
              </span>
            </div>
          )}
          <div className="flow" aria-label="workflow steps">
            <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} fitView nodesDraggable={false} nodesConnectable={false} proOptions={{ hideAttribution: true }}>
              <Background />
              <Controls showInteractive={false} />
            </ReactFlow>
          </div>
          <ol className="steps" aria-label="steps as text">
            {graph.nodes.map((node) => (
              <li key={node.id}>
                {stateStyle(node.state).icon} {node.label} — {stateStyle(node.state).text}
              </li>
            ))}
          </ol>
        </div>
      </div>
    </section>
  );
}

/** Keeps the left list current without a refetch: new runs are prepended, known ones bump their counters. */
function touchRun(runs: RunSummary[], event: RunEvent): RunSummary[] {
  const status = event.type === 'run.finished' ? (event.outcome ?? 'running') : event.type === 'gate.waiting' ? 'waiting' : 'running';
  const known = runs.find((run) => run.runId === event.runId);
  if (known === undefined) return [{ runId: event.runId, workflow: event.workflow, status, startedAt: event.timestamp, lastEventAt: event.timestamp, eventCount: 1 }, ...runs];
  return runs.map((run) => (run.runId === event.runId ? { ...run, status, lastEventAt: event.timestamp, eventCount: run.eventCount + 1 } : run));
}
