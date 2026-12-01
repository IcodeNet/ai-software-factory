import { Background, Controls, ReactFlow, type Edge } from '@xyflow/react';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest, type ApiError } from './api';
import { Issue } from './fix-popup';
import { stagesFrom } from './pipeline-model';
import type { SettingRow } from './setting-rows';
import { StageFlowNode, type StageNodeType } from './stage-node';

interface SettingsData {
  groups: Array<{ name: string; settings: SettingRow[] }>;
}

const NODE_TYPES = { stage: StageFlowNode };
const COLUMN_WIDTH = 270;

export function PipelinePage(): ReactElement {
  const [rows, setRows] = useState<SettingRow[] | undefined>();
  const [problem, setProblem] = useState<ApiError | undefined>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const result = await apiRequest<SettingsData>('GET', '/api/settings');
    if (result.ok) setRows(result.data.groups.flatMap((group) => group.settings));
    else setProblem(result.error);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const set = useCallback(
    async (key: string, value: string): Promise<void> => {
      setBusy(true);
      setProblem(undefined);
      const result = await apiRequest<unknown>('POST', '/api/settings', { key, value });
      await load();
      // After the reload, so the message never says "off" while the switch still shows on.
      if (result.ok) setStatus(`${key} set to ${value}. Restart the gateway for it to take effect.`);
      else setProblem(result.error);
      setBusy(false);
    },
    [load],
  );

  const stages = useMemo(() => stagesFrom(rows ?? []), [rows]);
  const nodes: StageNodeType[] = useMemo(
    () => stages.map((stage, index) => ({ id: stage.id, type: 'stage', position: { x: index * COLUMN_WIDTH, y: 0 }, data: { stage, busy, onSet: (key: string, value: string) => void set(key, value) } })),
    [stages, busy, set],
  );
  const edges: Edge[] = useMemo(() => stages.slice(1).map((stage, index) => ({ id: `e-${index}`, source: stages[index]?.id ?? '', target: stage.id })), [stages]);

  if (rows === undefined && problem === undefined) return <p role="status">Loading the pipeline…</p>;

  return (
    <section aria-labelledby="pipeline-heading" className="pipeline">
      <h2 id="pipeline-heading">Pipeline</h2>
      <p className="count">The steps every ticket goes through, in order. Steps that keep work safe are locked on. Changes are saved to your settings file and apply after the gateway restarts.</p>
      {problem !== undefined && (
        <div role="alert" className="banner">
          <Issue message={problem.error} fix={problem.fix} />
        </div>
      )}
      {status !== '' && problem === undefined && (
        <p role="status" className="pipeline-status">
          {status}
        </p>
      )}
      <div className="pipeline-flow" style={{ height: 340 }}>
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} defaultViewport={{ x: 16, y: 16, zoom: 1 }} minZoom={0.5} panOnDrag zoomOnScroll={false} nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} proOptions={{ hideAttribution: true }}>
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </section>
  );
}
