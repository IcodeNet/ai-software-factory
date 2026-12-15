import type { ReactElement } from 'react';
import { useState } from 'react';
import { Icon } from './icons';
import { ProblemList, type Problem } from './problems';
import type { SettingRow } from './setting-rows';
import { SettingsTable } from './setting-rows';
import { keysForStep, nextStepIndex, previousStepIndex, stepState, WIZARD_STEPS, type StepState } from './wizard-steps';

interface Props {
  rows: SettingRow[];
  hints: Record<string, string>;
  status: string;
  check: { problems: Problem[] } | undefined;
  onSave: (key: string, value: string) => Promise<void>;
  onReveal: (key: string) => Promise<void>;
  onCheck: () => Promise<void>;
  onAllSettings: () => void;
  /** The settings file's name, for the save warnings. */
  settingsFile?: string;
}

const STATE_LABEL: Record<StepState, string> = { done: 'done', todo: 'to do', optional: 'optional', final: '' };

function Progress({ index, rows, onPick }: { index: number; rows: SettingRow[]; onPick: (position: number) => void }): ReactElement {
  const isSet = (key: string): boolean => rows.find((row) => row.key === key)?.isSet === true;
  return (
    <ol className="wiz-steps" aria-label="Setup progress">
      {WIZARD_STEPS.map((step, position) => {
        const state = stepState(step, isSet);
        return (
          <li key={step.id}>
            <button type="button" className={position === index ? 'step-link now' : 'step-link'} aria-current={position === index ? 'step' : undefined} onClick={() => onPick(position)}>
              <Icon name={step.id} />
              <span>{step.title}</span>
              {STATE_LABEL[state] === '' ? null : <small className={state === 'done' ? 'ok' : state === 'todo' ? 'warn' : 'count'}>{state === 'done' ? '✓ done' : STATE_LABEL[state]}</small>}
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/** One plain question per screen. Every answer is saved at once by the same API as the all-settings table. */
export function Wizard({ rows, hints, status, check, onSave, onReveal, onCheck, onAllSettings, settingsFile }: Props): ReactElement {
  const [index, setIndex] = useState(0);
  const step = WIZARD_STEPS[index] ?? WIZARD_STEPS[0]!;
  const valueOf = (key: string): string | undefined => rows.find((row) => row.key === key)?.value ?? undefined;
  const visible = keysForStep(step, valueOf)
    .map((key) => rows.find((row) => row.key === key))
    .filter((row): row is SettingRow => row !== undefined);
  const last = index === WIZARD_STEPS.length - 1;

  return (
    <div className="wizard">
      <Progress index={index} rows={rows} onPick={setIndex} />
      <section aria-labelledby="step-heading" className="step-body">
        <p className="count">
          Step {index + 1} of {WIZARD_STEPS.length} · {step.required ? 'required' : 'optional, you can skip'}
        </p>
        <h2 id="step-heading">
          <Icon name={step.id} size={22} /> {step.question}
        </h2>
        <p>{step.why}</p>
        {visible.length > 0 && <SettingsTable title={step.title} rows={visible.map((row) => ({ row }))} hints={hints} onSave={onSave} onReveal={onReveal} settingsFile={settingsFile} />}
        {last && (
          <>
            <button type="button" onClick={() => void onCheck()}>
              Run the final check
            </button>
            {check !== undefined && (check.problems.length === 0 ? <p className="ok">✓ Everything is ready. The factory can start.</p> : <ProblemList problems={check.problems} />)}
          </>
        )}
        <p role="status" aria-live="polite" className="count">
          {status}
        </p>
      </section>
      <div className="wizard-nav">
        <button type="button" onClick={() => setIndex(previousStepIndex(index))} disabled={index === 0}>
          Back
        </button>
        {!last && (
          <button type="button" className="primary" onClick={() => setIndex(nextStepIndex(index))}>
            {step.required ? 'Next' : 'Skip or continue'}
          </button>
        )}
        <button type="button" className="link" onClick={onAllSettings}>
          All settings
        </button>
      </div>
    </div>
  );
}
