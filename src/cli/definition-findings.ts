import type { DefinitionLayer } from '../definition/apply';
import { unsetFix } from './fixes';
import { CLI, type Problem } from './types';

/** Single quotes keep a path with spaces as one argument when the Fix line is pasted. */
const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

/**
 * An invalid definition is a problem, since the gateway refuses to start. A key set in the shell or `.env` that the
 * definition also names is only a note: the local value wins on purpose, and the note keeps that visible.
 */
export function definitionFindings(layer: DefinitionLayer, shell: NodeJS.ProcessEnv): { problems: Problem[]; notes: Problem[] } {
  if (layer.state === 'off') return { problems: [], notes: [] };
  if (layer.state === 'invalid') {
    const fix = `edit ${layer.file}, then ${CLI} definition validate --file ${quote(layer.file)}`;
    return { problems: layer.problems.map((message) => ({ key: 'FACTORY_DEFINITION', message, fix })), notes: [] };
  }
  const notes = layer.overridden.map((key): Problem => {
    const inShell = shell[key] !== undefined;
    const fix = inShell ? `unset ${key}   # lets factory.json decide; keep it to override on purpose` : `${unsetFix(key)}   # lets factory.json decide; keep it to override on purpose`;
    return { key, message: `${key} is set in the ${inShell ? 'shell' : 'settings file'} and wins over factory.json (${layer.name})`, fix };
  });
  return { problems: [], notes };
}
