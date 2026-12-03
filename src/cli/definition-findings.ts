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
    const notFound = shell.FACTORY_DEFINITION !== undefined ? 'unset FACTORY_DEFINITION' : unsetFix('FACTORY_DEFINITION');
    const fix = layer.missing ? `${notFound}   # or create the file it names` : `${CLI} definition validate --file ${quote(layer.file)}   # lists each field to change`;
    return { problems: layer.problems.map((message) => ({ key: 'FACTORY_DEFINITION', message, fix })), notes: [] };
  }
  const notes = layer.overridden.map((key): Problem => {
    const inShell = shell[key] !== undefined;
    const fix = inShell ? `unset ${key}   # lets factory.json decide; keep it to override on purpose` : `${unsetFix(key)}   # lets factory.json decide; keep it to override on purpose`;
    return { key, message: `${key} is set in the ${inShell ? 'shell' : 'settings file'} and wins over factory.json (${layer.name})`, fix };
  });
  return { problems: [], notes };
}
