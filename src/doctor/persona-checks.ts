import { loadPersonas, PersonaLoadError, type LoadPersonasOptions } from '../personas/loader';
import type { CheckResult } from './checks';

export interface PersonaCheckDeps {
  load: (options: LoadPersonasOptions) => { list(): { id: string }[]; originOf(id: string): 'default' | 'project' | undefined };
}

export const realPersonaCheckDeps: PersonaCheckDeps = { load: loadPersonas };

/**
 * The gateway refuses to start on a bad persona folder, so the doctor loads it first. It reports counts and the
 * loader's problems, such as a project file that widens a default; a persona's prompt is never printed. Unset is valid.
 */
export function checkPersonas(settings: { PERSONAS_DIR?: string; PERSONAS_PROJECT_DIR?: string }, deps: PersonaCheckDeps): CheckResult[] {
  if (!settings.PERSONAS_DIR) return [{ name: 'personas', ok: true, required: false, detail: 'PERSONAS_DIR unset; personas not enforced' }];
  try {
    const registry = deps.load({ defaultsDir: settings.PERSONAS_DIR, projectDir: settings.PERSONAS_PROJECT_DIR || undefined });
    const personas = registry.list();
    const overrides = personas.filter((persona) => registry.originOf(persona.id) === 'project').length;
    return [{ name: 'personas', ok: true, required: true, detail: `${personas.length} loaded from ${settings.PERSONAS_DIR}, ${overrides} narrowed by project files` }];
  } catch (error) {
    const detail = error instanceof PersonaLoadError ? `${error.file}: ${error.problems.join('; ')}` : `${settings.PERSONAS_DIR}: ${error instanceof Error ? error.message : 'unreadable'}`;
    return [{ name: 'personas', ok: false, required: true, detail }];
  }
}
