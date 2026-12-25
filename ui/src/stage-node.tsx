import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import type { ReactElement } from 'react';
import { useState } from 'react';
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
      {control.kind === 'plan' && <PlanControl key={control.snippet} summary={control.summary} snippet={control.snippet} />}
      {control.kind === 'readonly' && (
        <p className="stage-control nodrag nopan">
          <span>{control.summary}</span> <a href="#/setup">Edit in Setup</a>
        </p>
      )}
      <Handle type="source" position={Position.Right} />
    </div>
  );
}

/** Read-only: the plan stage is changed in factory.json by pull request, so the screen hands over the block to paste. */
function PlanControl({ summary, snippet }: { summary: string; snippet: string }): ReactElement {
  const [copied, setCopied] = useState<'idle' | 'copied' | 'failed'>('idle');
  const copy = (): void => {
    navigator.clipboard.writeText(snippet).then(
      () => setCopied('copied'),
      () => setCopied('failed'),
    );
  };
  return (
    <div className="stage-control stage-plan nodrag nopan">
      <span className="stage-plan-summary">{summary}</span>
      <button type="button" className="stage-plan-copy" onClick={copy}>
        {copied === 'copied' ? 'Copied' : 'Copy JSON snippet'}
      </button>
      <span role="status">{copied === 'copied' ? 'Copied to the clipboard.' : copied === 'failed' ? 'Copy was refused; select the block below.' : ''}</span>
      <details>
        <summary>Show the block for factory.json</summary>
        <pre className="stage-plan-snippet">{snippet}</pre>
      </details>
    </div>
  );
}

export interface GateNodeData extends Record<string, unknown> {
  /** Plan gates waiting now; undefined when the inbox could not be read. */
  waiting: number | undefined;
  /** The change request limit, said in words too, for readers who cannot see the dashed arrow. */
  maxRevisions: number;
}

export type GateNodeType = Node<GateNodeData, 'gate'>;

/** The person's checkpoint after the plan stage: how many plans wait for a decision now. */
export function GateFlowNode({ data }: NodeProps<GateNodeType>): ReactElement {
  const text = data.waiting === undefined ? 'Waiting now: not known (the inbox could not be read)' : `Waiting now: ${data.waiting}`;
  return (
    <div className="stage stage-gate" aria-label="Plan gate">
      <Handle type="target" position={Position.Top} />
      <strong>Plan gate</strong>
      <p className="stage-what">A person approves the plan, edits it and confirms, or asks for changes (at most {data.maxRevisions}).</p>
      <p className="stage-gate-count">{text}</p>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
