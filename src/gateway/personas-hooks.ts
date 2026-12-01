import path from 'node:path';
import { createGitSnapshot, createRefusedWorkSaver, withPersonaGuard, type RefusedWorkLogger } from '../adapters/agent/persona-guard';
import { protectedPathPrefix, type Config } from '../config/env';
import { createProtectedPathsHook } from '../hooks/protected-paths';
import { HookRunner, type HookLogger } from '../hooks/runner';
import type { CommandRunner } from '../lib/run-command';
import { loadPersonas, type EnforcedPersonaRegistry } from '../personas/loader';
import type { AgentRunnerPort } from '../ports/agent-runner';
import type { Hook } from '../ports/hook';

export type PersonasHooksConfig = Pick<Config, 'PERSONAS_DIR' | 'PERSONAS_PROJECT_DIR' | 'HOOKS_ENABLED' | 'HOOK_PROTECTED_PATHS'>;

export interface PersonasAndHooks {
  personas?: EnforcedPersonaRegistry;
  hooks?: HookRunner;
}

function builtInHook(id: PersonasHooksConfig['HOOKS_ENABLED'][number], config: PersonasHooksConfig): Hook {
  if (id === 'protected-paths') return createProtectedPathsHook(config.HOOK_PROTECTED_PATHS.map((glob) => protectedPathPrefix(glob) ?? glob));
  throw new Error(`unknown built-in hook ${String(id)}`);
}

/**
 * Builds the persona registry and the hook runner from config. Either is left out when its setting is unset, so the
 * gateway behaves as it did before. A bad persona folder throws `PersonaLoadError` here, which stops startup.
 */
export function wirePersonasAndHooks(config: PersonasHooksConfig, logger: HookLogger): PersonasAndHooks {
  const wired: PersonasAndHooks = {};
  if (config.PERSONAS_DIR !== undefined) {
    const projectDir = config.PERSONAS_PROJECT_DIR === undefined ? undefined : path.resolve(config.PERSONAS_PROJECT_DIR);
    wired.personas = loadPersonas({ defaultsDir: path.resolve(config.PERSONAS_DIR), projectDir });
    const projectIds = wired.personas.list().flatMap((persona) => (wired.personas?.originOf(persona.id) === 'project' ? [persona.id] : []));
    logger.info({ personas: wired.personas.list().length, projectOverrides: projectIds }, 'personas loaded and enforced');
  }
  if (config.HOOKS_ENABLED.length > 0) {
    wired.hooks = new HookRunner(
      config.HOOKS_ENABLED.map((id) => builtInHook(id, config)),
      logger,
    );
    logger.info({ hooks: config.HOOKS_ENABLED }, 'pipeline hooks enabled');
  }
  return wired;
}

/** Wraps the agent runner in the persona guard when a registry is loaded; without one the runner is returned as is. */
export function guardAgentRunner(
  runner: AgentRunnerPort,
  personas: EnforcedPersonaRegistry | undefined,
  commandRunner: CommandRunner,
  refused?: { directory: string; logger: RefusedWorkLogger },
): AgentRunnerPort {
  if (!personas) return runner;
  const saveRefusedWork = refused ? createRefusedWorkSaver(commandRunner, refused.directory, refused.logger) : undefined;
  return withPersonaGuard(runner, { registry: personas, snapshot: createGitSnapshot(commandRunner), saveRefusedWork });
}
