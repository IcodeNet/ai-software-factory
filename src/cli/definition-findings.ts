import path from 'node:path';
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
  const fileName = path.basename(layer.file);
  const notes = layer.overridden.map((key): Problem => {
    const inShell = shell[key] !== undefined;
    const why = `# lets the factory definition file (${fileName}) decide; keep it to override on purpose`;
    const fix = inShell ? `unset ${key}   ${why}` : `${unsetFix(key)}   ${why}`;
    return { key, message: `${key} is set in the ${inShell ? 'shell' : 'settings file'} and wins over the factory definition file (${fileName}, definition name ${layer.name})`, fix };
  });
  return { problems: [], notes };
}
