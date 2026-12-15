import type { ReactElement } from 'react';
import { ProblemList } from './problems';

export interface DefinitionInfo {
  path: string;
  valid: boolean;
  name: string | null;
  description: string | null;
  problems: { message: string; fix: string }[];
  keys: string[];
  overridden: { key: string; by: 'shell' | 'file' }[];
}

const WINS: Record<'shell' | 'file', string> = { shell: 'the shell wins', file: 'the settings file wins' };

/** Read-only on purpose: the definition is changed in its file, by pull request, never from this page. */
export function DefinitionPanel({ definition }: { definition: DefinitionInfo }): ReactElement {
  const winners = new Map(definition.overridden.map((entry) => [entry.key, entry.by]));
  return (
    <fieldset className="definition-panel">
      <legend>Factory definition (read-only)</legend>
      <p>The factory definition is one file, named by FACTORY_DEFINITION, that fills any setting the shell or the settings file (.env) leaves blank. Change it in the file itself; this page only shows it.</p>
      <dl>
        <dt>Name</dt>
        <dd>{definition.name ?? '(unknown until the file is valid)'}</dd>
        {definition.description === null ? null : (
          <>
            <dt>Description</dt>
            <dd>{definition.description}</dd>
          </>
        )}
        <dt>File</dt>
        <dd>
          <code>{definition.path}</code>
        </dd>
        <dt>State</dt>
        <dd className={definition.valid ? 'ok' : 'fail'}>{definition.valid ? '✓ valid' : '✗ not valid: the gateway will not start until each problem below is fixed'}</dd>
      </dl>
      {definition.problems.length > 0 && <ProblemList problems={definition.problems} />}
      {definition.valid && (
        <>
          <p>
            It sets {definition.keys.length} setting{definition.keys.length === 1 ? '' : 's'}
            {definition.overridden.length === 0 ? '.' : `; ${definition.overridden.length === 1 ? '1 of them is' : `${definition.overridden.length} of them are`} set again locally, and the local value wins.`}
          </p>
          <ul className="definition-keys">
            {definition.keys.map((key) => {
              const by = winners.get(key);
              return (
                <li key={key}>
                  <code>{key}</code>
                  {by === undefined ? null : <span className="warn"> ({WINS[by]})</span>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </fieldset>
  );
}
