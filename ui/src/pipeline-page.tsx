import { Background, Controls, ReactFlow, type Edge } from '@xyflow/react';
import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest, type ApiError } from './api';
import { Issue } from './fix-popup';
import { inboxFromResponse } from './inbox';
import { revisionLoopLabel, stagesFrom, waitingPlanGates, type PlanView } from './pipeline-model';
import type { SettingRow } from './setting-rows';
import { GateFlowNode, StageFlowNode, type GateNodeType, type StageNodeType } from './stage-node';

interface SettingsData {
  groups: Array<{ name: string; settings: SettingRow[] }>;
  definition?: { plan?: PlanView | null } | null;
}

const NODE_TYPES = { stage: StageFlowNode, gate: GateFlowNode };
/** Below the Plan box even with its block shown, which the stylesheet caps at 8rem and scrolls. */
const GATE_ROW_Y = 480;
const COLUMN_WIDTH = 270;

export function PipelinePage(): ReactElement {
  const [rows, setRows] = useState<SettingRow[] | undefined>();
  const [problem, setProblem] = useState<ApiError | undefined>();
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<PlanView | null>(null);
  const [waiting, setWaiting] = useState<number | undefined>();

  const load = useCallback(async () => {
    const result = await apiRequest<SettingsData>('GET', '/api/settings');
    if (result.ok) {
      setRows(result.data.groups.flatMap((group) => group.settings));
      setPlan(result.data.definition?.plan ?? null);
    } else setProblem(result.error);
    // With the stage off there is no gate to count, so the inbox is not read.
    const planOn = result.ok && (result.data.definition?.plan ?? null) !== null;
    const inbox = planOn ? await apiRequest<unknown>('GET', '/api/monitor/inbox') : undefined;
    setWaiting(inbox?.ok === true ? waitingPlanGates(inboxFromResponse(inbox.data).items) : undefined);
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

  const stages = useMemo(() => stagesFrom(rows ?? [], plan), [rows, plan]);
  const planIndex = stages.findIndex((stage) => stage.id === 'plan');
  const nodes: Array<StageNodeType | GateNodeType> = useMemo(() => {
    const stageNodes: Array<StageNodeType | GateNodeType> = stages.map((stage, index) => ({ id: stage.id, type: 'stage', position: { x: index * COLUMN_WIDTH, y: 0 }, data: { stage, busy, onSet: (key: string, value: string) => void set(key, value) } }));
    return plan === null ? stageNodes : [...stageNodes, { id: 'plan-gate', type: 'gate', position: { x: planIndex * COLUMN_WIDTH, y: GATE_ROW_Y }, data: { waiting, maxRevisions: plan.maxRevisions } }];
  }, [stages, busy, set, plan, planIndex, waiting]);
  const edges: Edge[] = useMemo(() => {
    const line = stages.slice(1).map((stage, index): Edge => ({ id: `e-${index}`, source: stages[index]?.id ?? '', target: stage.id }));
    if (plan === null) return line;
    return [...line, { id: 'e-plan-gate', source: 'plan', target: 'plan-gate' }, { id: 'e-plan-loop', source: 'plan-gate', target: 'plan', type: 'smoothstep', label: revisionLoopLabel(plan.maxRevisions), className: 'pipeline-loop', style: { strokeDasharray: '6 4' } }];
  }, [stages, plan]);

  if (rows === undefined && problem === undefined) return <p role="status">Loading the pipeline…</p>;

  return (
    <section aria-labelledby="pipeline-heading" className="pipeline">
      <h2 id="pipeline-heading">Pipeline</h2>
      <p className="count">The steps every ticket goes through, in order (Plan runs only for webhook tickets, when factory.json switches it on). Steps that keep work safe are locked on. Changes are saved to your settings file and apply after the gateway restarts. The Plan step is set in factory.json, so it is read-only here; copy its block and change the file by pull request.</p>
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
      <div className="pipeline-flow" style={{ height: plan === null ? 340 : 740 }}>
        <ReactFlow nodes={nodes} edges={edges} nodeTypes={NODE_TYPES} defaultViewport={{ x: 16, y: 16, zoom: 1 }} minZoom={0.5} panOnDrag zoomOnScroll={false} nodesDraggable={false} nodesConnectable={false} elementsSelectable={false} proOptions={{ hideAttribution: true }}>
          <Background />
          <Controls showInteractive={false} />
        </ReactFlow>
      </div>
    </section>
  );
}
