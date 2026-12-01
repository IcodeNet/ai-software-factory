import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { ReactElement } from 'react';
import type { Stage } from './pipeline-model';

export interface StageNodeData extends Record<string, unknown> {
  stage: Stage;
  busy: boolean;
  onSet: (key: string, value: string) => void;
}

export type StageNodeType = Node<StageNodeData, 'stage'>;

/** `nodrag nopan` keep a click on a control from being read as a drag of the diagram. */
export function StageFlowNode({ data }: NodeProps<StageNodeType>): ReactElement {
  const { stage, busy, onSet } = data;
  const { control } = stage;
  return (
    <div className={`stage stage-${control.kind}`} aria-label={stage.label}>
      <Handle type="target" position={Position.Left} />
      <strong>{stage.label}</strong>
      <p className="stage-what">{stage.what}</p>
      {control.kind === 'locked' && (
        <p className="stage-locked" title={control.reason}>
          Always on. {control.reason}
        </p>
      )}
      {control.kind === 'switch' && (
        <label className="stage-control nodrag nopan">
          <input type="checkbox" role="switch" checked={control.on} disabled={busy} onChange={(event) => onSet(control.key, event.target.checked ? 'true' : 'false')} />
          <span>{control.on ? 'On' : 'Off'}</span>
        </label>
      )}
      {control.kind === 'choice' && (
        <label className="stage-control nodrag nopan">
          <span className="sr-only">{stage.label} mode</span>
          <select data-key={control.key} value={control.value} disabled={busy} onChange={(event) => onSet(control.key, event.target.value)}>
            {control.options.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        </label>
      )}
      {control.kind === 'readonly' && (
        <p className="stage-control nodrag nopan">
          <span>{control.summary}</span> <a href="#/setup">Edit in Setup</a>
        </p>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
