import path from 'node:path';
import type { FilePolicy, Persona } from '../ports/persona';

export type PolicyDecision = { allowed: true } | { allowed: false; reason: string };

const ALLOWED: PolicyDecision = { allowed: true };

/** Turns a path into a repo-relative POSIX path, or undefined when it points outside the worktree. */
export function normaliseRepoPath(filePath: string): string | undefined {
  if (filePath.includes('\0')) return undefined;
  const posix = filePath.replace(/\\/g, '/');
  if (posix.startsWith('/') || /^[A-Za-z]:\//.test(posix)) return undefined;
  const normalised = path.posix.normalize(posix);
  if (normalised === '..' || normalised.startsWith('../')) return undefined;
  return normalised.replace(/^\.\//, '');
}

function matchesAny(file: string, globs: readonly string[]): string | undefined {
  return globs.find((glob) => path.posix.matchesGlob(file, glob));
}

/** Deny beats allow; a path no allow glob matches is refused. */
export function checkFilePolicy(policy: FilePolicy, filePath: string): PolicyDecision {
  const file = normaliseRepoPath(filePath);
  if (file === undefined) return { allowed: false, reason: `path ${filePath} is outside the worktree` };
  const denied = matchesAny(file, policy.deny);
  if (denied) return { allowed: false, reason: `path ${file} matches deny glob ${denied}` };
  if (!matchesAny(file, policy.allow)) return { allowed: false, reason: `path ${file} matches no allow glob` };
  return ALLOWED;
}

export function checkTool(persona: Pick<Persona, 'id' | 'allowedTools'>, tool: string): PolicyDecision {
  if (persona.allowedTools.includes(tool)) return ALLOWED;
  return { allowed: false, reason: `persona ${persona.id} may not call tool ${tool}` };
}

/**
 * A project file may only narrow its default. Tools must be a subset. Every default deny must stay. Each allow glob
 * must sit inside a default allow glob, judged by reading the project glob as a path against the default glob. That
 * test is a load-time guard only; `effectivePolicy` is what makes widening impossible at run time.
 */
export function narrowingViolations(base: Persona, override: Persona): string[] {
  const violations: string[] = [];
  const extraTools = override.allowedTools.filter((tool) => !base.allowedTools.includes(tool));
  if (extraTools.length > 0) violations.push(`adds tools ${extraTools.join(', ')}`);
  const droppedDenies = base.filePolicy.deny.filter((glob) => !override.filePolicy.deny.includes(glob));
  if (droppedDenies.length > 0) violations.push(`drops deny globs ${droppedDenies.join(', ')}`);
  const widerAllows = override.filePolicy.allow.filter((glob) => glob.startsWith('!') || !base.filePolicy.allow.some((baseGlob) => glob === baseGlob || path.posix.matchesGlob(glob, baseGlob)));
  if (widerAllows.length > 0) violations.push(`allow globs not inside a default allow glob: ${widerAllows.join(', ')}`);
  if (base.tier === 'low' && override.tier === 'high') violations.push('raises the tier from low to high');
  if (override.outputSchemaRef !== base.outputSchemaRef) violations.push('changes the output schema');
  return violations;
}

/** A path must pass both the default and the project policy, so no glob trick in a project file can widen access. */
export function effectivePolicy(base: FilePolicy, override: FilePolicy): FilePolicy & { check(filePath: string): PolicyDecision } {
  const deny = [...new Set([...base.deny, ...override.deny])];
  return {
    allow: override.allow,
    deny,
    check(filePath) {
      const baseDecision = checkFilePolicy(base, filePath);
      if (!baseDecision.allowed) return baseDecision;
      return checkFilePolicy({ allow: override.allow, deny }, filePath);
    },
  };
}
