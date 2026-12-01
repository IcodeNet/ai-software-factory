/** Persona files: loading, schema checks, and the code-side rules a prompt cannot enforce. */
export { parseFrontMatter, FrontMatterError, type FrontMatterValue, type ParsedDocument } from './front-matter';
export { createPersonaGuard, PersonaPolicyError, type PersonaGuard } from './guard';
export { DEFAULT_PERSONA_IDS, defaultPersonasDir, KNOWN_TOOLS, loadPersonas, parsePersona, PersonaLoadError, type EnforcedPersonaRegistry, type LoadPersonasOptions } from './loader';
export { checkOutput, isOutputSchemaRef, OUTPUT_SCHEMAS, type OutputCheck, type OutputSchemaRef } from './output-schemas';
export { checkFilePolicy, checkTool, effectivePolicy, narrowingViolations, normaliseRepoPath, type PolicyDecision } from './policy';
