import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { personaSchema, type Persona, type PersonaRegistry } from '../ports/persona';
import { parseFrontMatter, type FrontMatterValue } from './front-matter';
import { isOutputSchemaRef } from './output-schemas';
import { effectivePolicy, narrowingViolations, type PolicyDecision } from './policy';

/** Tool names a runner can expose. A persona naming any other tool fails at load, so a typo cannot hide a grant. */
export const KNOWN_TOOLS = ['read-file', 'write-file', 'search-code', 'read-diff', 'run-verify'] as const;

/** The personas the gateway ships. A project may narrow these but not add new ones. */
export const DEFAULT_PERSONA_IDS = ['triager', 'planner', 'coder', 'tester', 'fixer', 'reviewer', 'code-reviewer', 'release-writer'] as const;

/** A bad persona file stops startup, so the error names the file and every problem in it. */
export class PersonaLoadError extends Error {
  constructor(
    readonly file: string,
    readonly problems: string[],
  ) {
    super(`persona file ${file} is invalid: ${problems.join('; ')}`);
    this.name = 'PersonaLoadError';
  }
}

/** A persona file larger than this stops startup. */
export const MAX_PERSONA_FILE_BYTES = 64 * 1024;

function asStringList(value: FrontMatterValue | undefined): FrontMatterValue | undefined {
  return typeof value === 'string' && value === '' ? [] : value;
}

/** Maps front matter plus body onto the persona shape, then checks it with the port's zod schema and the extra rules. */
export function parsePersona(source: string, file: string): Persona {
  let parsed;
  try {
    parsed = parseFrontMatter(source);
  } catch (error) {
    throw new PersonaLoadError(file, [error instanceof Error ? error.message : 'unreadable front matter']);
  }
  const { data, body } = parsed;
  const policy = data['filePolicy'];
  const candidate = {
    id: data['id'],
    job: data['job'],
    tone: data['tone'],
    tier: data['tier'],
    allowedTools: asStringList(data['allowedTools']),
    filePolicy: typeof policy === 'object' && !Array.isArray(policy) ? { allow: asStringList(policy['allow']) ?? [], deny: asStringList(policy['deny']) ?? [] } : policy,
    inputs: asStringList(data['inputs']),
    outputSchemaRef: data['outputSchemaRef'],
    prompt: body,
  };
  const known = new Set(['id', 'job', 'tone', 'tier', 'allowedTools', 'filePolicy', 'inputs', 'outputSchemaRef']);
  const unknownKeys = Object.keys(data).filter((key) => !known.has(key));
  const result = personaSchema.strict().safeParse(candidate);
  const problems = unknownKeys.map((key) => `unknown key ${key}`);
  if (!result.success) problems.push(...result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  if (result.success) {
    const persona = result.data;
    const unknownTools = persona.allowedTools.filter((tool) => !(KNOWN_TOOLS as readonly string[]).includes(tool));
    if (unknownTools.length > 0) problems.push(`unknown tools ${unknownTools.join(', ')}`);
    if (!isOutputSchemaRef(persona.outputSchemaRef)) problems.push(`unknown output schema ${persona.outputSchemaRef}`);
    const writes = persona.allowedTools.includes('write-file');
    if (writes && persona.filePolicy.allow.length === 0) problems.push('write-file needs at least one allow glob');
    const fileName = path.basename(file, '.md');
    if (fileName !== persona.id) problems.push(`file name ${fileName} must match id ${persona.id}`);
  }
  if (problems.length > 0 || !result.success) throw new PersonaLoadError(file, problems);
  return result.data;
}

/** A persona with the SHA-256 of the exact bytes it was parsed from, so a record of this load never reads the file again. */
interface ReadPersona {
  persona: Persona;
  sha256: string;
}

/** The loader reads only regular files: a link in a persona folder is skipped, not followed. */
const isPersonaEntry = (entry: fs.Dirent) => entry.isFile() && entry.name.endsWith('.md') && entry.name.toLowerCase() !== 'readme.md';

/**
 * The file `loadPersonas` takes a persona from: the project copy when it is a regular file, else the default when it
 * is one; undefined when neither is. So a report that names "the file the gateway loads" picks the same one.
 */
export function loadedPersonaFile(personaId: string, dirs: { defaultsDir?: string | undefined; projectDir?: string | undefined }): string | undefined {
  const regular = (dir: string | undefined) => {
    if (dir === undefined || !fs.existsSync(dir)) return undefined;
    const entry = fs.readdirSync(dir, { withFileTypes: true }).find((candidate) => candidate.name === `${personaId}.md`);
    return entry !== undefined && isPersonaEntry(entry) ? path.join(dir, entry.name) : undefined;
  };
  return regular(dirs.projectDir) ?? regular(dirs.defaultsDir);
}

function readPersonaDir(dir: string): ReadPersona[] {
  const files = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter(isPersonaEntry)
    .map((entry) => path.join(dir, entry.name))
    .sort();
  return files.map((file) => {
    const size = fs.statSync(file).size;
    if (size > MAX_PERSONA_FILE_BYTES) throw new PersonaLoadError(file, [`file is ${size} bytes; the limit is ${MAX_PERSONA_FILE_BYTES}`]);
    const bytes = fs.readFileSync(file);
    return { persona: parsePersona(bytes.toString('utf8'), file), sha256: createHash('sha256').update(bytes).digest('hex') };
  });
}

export interface LoadPersonasOptions {
  defaultsDir: string;
  /** A project's override directory. Missing is fine; a present but bad file stops startup. */
  projectDir?: string;
}

export interface EnforcedPersonaRegistry extends PersonaRegistry {
  /** Checks a path against the default and project policies together. */
  checkFile(personaId: string, filePath: string): PolicyDecision;
  /** SHA-256 of the bytes the active persona was parsed from (the project copy when it won), or undefined for an unknown id. */
  fileSha256Of(personaId: string): string | undefined;
}

/**
 * Loads the defaults, then the project's narrowing overrides. Every default id must be present, and a project file
 * that widens anything, or names a new id, stops startup.
 */
export function loadPersonas(options: LoadPersonasOptions): EnforcedPersonaRegistry {
  const defaultReads = readPersonaDir(options.defaultsDir);
  const defaults = new Map(defaultReads.map(({ persona }) => [persona.id, persona]));
  const hashes = new Map(defaultReads.map(({ persona, sha256 }) => [persona.id, sha256]));
  const missing = DEFAULT_PERSONA_IDS.filter((id) => !defaults.has(id));
  if (missing.length > 0) throw new PersonaLoadError(options.defaultsDir, [`missing default personas ${missing.join(', ')}`]);

  const projectDirExists = options.projectDir !== undefined && fs.existsSync(options.projectDir);
  const overrides = projectDirExists ? readPersonaDir(options.projectDir as string) : [];
  const active = new Map(defaults);
  const origins = new Map<string, 'default' | 'project'>([...defaults.keys()].map((id) => [id, 'default']));
  const policies = new Map([...defaults.values()].map((persona) => [persona.id, effectivePolicy(persona.filePolicy, persona.filePolicy)]));

  for (const { persona: override, sha256 } of overrides) {
    const file = path.join(options.projectDir as string, `${override.id}.md`);
    const base = defaults.get(override.id);
    if (!base) throw new PersonaLoadError(file, [`project files may only narrow a default persona; ${override.id} is not one`]);
    const violations = narrowingViolations(base, override);
    if (violations.length > 0) throw new PersonaLoadError(file, violations.map((violation) => `widens the default: ${violation}`));
    const policy = effectivePolicy(base.filePolicy, override.filePolicy);
    active.set(override.id, { ...override, filePolicy: { allow: policy.allow, deny: policy.deny } });
    policies.set(override.id, policy);
    origins.set(override.id, 'project');
    hashes.set(override.id, sha256);
  }

  return {
    get: (id) => active.get(id),
    list: () => [...active.values()],
    originOf: (id) => origins.get(id),
    checkFile: (personaId, filePath) => {
      const policy = policies.get(personaId);
      if (!policy) return { allowed: false, reason: `unknown persona ${personaId}` };
      return policy.check(filePath);
    },
    fileSha256Of: (id) => hashes.get(id),
  };
}

/** The persona files shipped in the repo root. */
export function defaultPersonasDir(repoRoot: string = path.resolve(__dirname, '..', '..')): string {
  return path.join(repoRoot, 'personas');
}
