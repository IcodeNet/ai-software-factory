import { z } from 'zod';
import type { ModelTier } from './model';

/** Glob patterns. A deny match always wins over an allow match. */
export interface FilePolicy {
  allow: string[];
  deny: string[];
}

/**
 * One role an agent plays in a workflow, kept as a file. Tools and file access are enforced by code;
 * the prompt only describes the job.
 */
export interface Persona {
  id: string;
  /** One sentence: what this persona is for. */
  job: string;
  tone: string;
  tier: ModelTier;
  /** Tool names the runner exposes. Any other tool call is refused. */
  allowedTools: string[];
  filePolicy: FilePolicy;
  /** Names of the inputs the persona expects, for example `event`, `retrieved`, `diff`. */
  inputs: string[];
  /** Id of the zod schema its output must pass. Output that fails is rejected, not repaired. */
  outputSchemaRef: string;
  prompt: string;
}

export const personaSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  job: z.string().min(1).max(300),
  tone: z.string().max(200),
  tier: z.enum(['low', 'high']),
  allowedTools: z.array(z.string()),
  filePolicy: z.object({ allow: z.array(z.string()), deny: z.array(z.string()) }),
  inputs: z.array(z.string()),
  outputSchemaRef: z.string().min(1),
  prompt: z.string().min(1).max(20_000),
});

/** Built-in personas merged with a project's override directory; a project file with the same id wins. */
export interface PersonaRegistry {
  get(id: string): Persona | undefined;
  list(): Persona[];
  /** Where a persona came from, so reviewers can see when a project changed a default. */
  originOf(id: string): 'default' | 'project' | undefined;
}
