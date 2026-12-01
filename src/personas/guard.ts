import type { Persona } from '../ports/persona';
import type { EnforcedPersonaRegistry } from './loader';
import { checkOutput, type OutputCheck } from './output-schemas';
import { checkTool, type PolicyDecision } from './policy';

/** Raised when a persona tries something its file forbids. The run must stop; callers never retry it. */
export class PersonaPolicyError extends Error {
  constructor(
    readonly personaId: string,
    reason: string,
  ) {
    super(reason);
    this.name = 'PersonaPolicyError';
  }
}

/** The checks a runner calls for one persona. The prompt only describes the job; these are the controls. */
export interface PersonaGuard {
  readonly persona: Persona;
  checkTool(tool: string): PolicyDecision;
  checkFile(filePath: string): PolicyDecision;
  /** Runs `call` only when the tool is allowed; otherwise throws before anything runs. */
  callTool<T>(tool: string, call: () => Promise<T>): Promise<T>;
  checkOutput(output: unknown): OutputCheck;
  /** For coding CLIs that edit files themselves: nothing could stop the edit, so every changed path is checked after. */
  checkChangedFiles(files: readonly string[]): PolicyDecision;
}

export function createPersonaGuard(registry: EnforcedPersonaRegistry, personaId: string): PersonaGuard {
  const persona = registry.get(personaId);
  if (!persona) throw new PersonaPolicyError(personaId, `unknown persona ${personaId}`);
  return {
    persona,
    checkTool: (tool) => checkTool(persona, tool),
    checkFile: (filePath) => registry.checkFile(personaId, filePath),
    callTool: async (tool, call) => {
      const decision = checkTool(persona, tool);
      if (!decision.allowed) throw new PersonaPolicyError(personaId, decision.reason);
      return call();
    },
    checkOutput: (output) => checkOutput(persona.outputSchemaRef, output),
    checkChangedFiles: (files) => {
      const refused = files.filter((file) => !registry.checkFile(personaId, file).allowed);
      if (refused.length === 0) return { allowed: true };
      return { allowed: false, reason: `persona ${personaId} changed files outside its policy: ${refused.join(', ')}` };
    },
  };
}
