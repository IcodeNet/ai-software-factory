import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makeMockLogger } from '../logging/__mocks__/makeMockLogger.mock';
import { AGENT_RUN_OK } from '../ports/agent-runner';
import { PersonaLoadError } from '../personas/loader';
import { makeMockWorkEvent } from '../workflows/__mocks__/makeMockWorkEvent.mock';
import { guardAgentRunner, wirePersonasAndHooks, type PersonasHooksConfig } from './personas-hooks';

const SHIPPED = path.resolve(__dirname, '..', '..', 'personas');
const FIXTURES = path.resolve(__dirname, '..', 'personas', '__fixtures__');
const OFF: PersonasHooksConfig = { PERSONAS_DIR: undefined, PERSONAS_PROJECT_DIR: undefined, HOOKS_ENABLED: [], HOOK_PROTECTED_PATHS: [] };
const INFRA_DIFF = 'diff --git a/infra/main.bicep b/infra/main.bicep\n@@ -0,0 +1 @@\n+x';

describe('wirePersonasAndHooks', () => {
  it('should return neither personas nor hooks when nothing is configured', () => {
    expect(wirePersonasAndHooks(OFF, makeMockLogger())).toEqual({});
  });

  it('should load the ten shipped personas when PERSONAS_DIR points at them', () => {
    const { personas } = wirePersonasAndHooks({ ...OFF, PERSONAS_DIR: SHIPPED }, makeMockLogger());

    expect(personas?.list()).toHaveLength(10);
  });

  it('should apply a narrowing project override when PERSONAS_PROJECT_DIR is set', () => {
    const { personas } = wirePersonasAndHooks({ ...OFF, PERSONAS_DIR: SHIPPED, PERSONAS_PROJECT_DIR: path.join(FIXTURES, 'narrow') }, makeMockLogger());

    expect(personas?.originOf('coder')).toBe('project');
  });

  it('should throw a persona load error when a project file widens a default', () => {
    expect(() => wirePersonasAndHooks({ ...OFF, PERSONAS_DIR: SHIPPED, PERSONAS_PROJECT_DIR: path.join(FIXTURES, 'wider-tools') }, makeMockLogger())).toThrow(PersonaLoadError);
  });

  it('should throw a persona load error when the defaults folder is missing personas', () => {
    expect(() => wirePersonasAndHooks({ ...OFF, PERSONAS_DIR: path.join(FIXTURES, 'narrow') }, makeMockLogger())).toThrow('missing default personas');
  });

  it('should block a pull request touching a protected folder when the protected-paths hook is enabled', async () => {
    const { hooks } = wirePersonasAndHooks({ ...OFF, HOOKS_ENABLED: ['protected-paths'], HOOK_PROTECTED_PATHS: ['infra/**'] }, makeMockLogger());

    const verdict = await hooks?.run({ point: 'beforePullRequest', workflowId: 'ticket-to-pr', event: makeMockWorkEvent(), diff: INFRA_DIFF });

    expect(verdict).toEqual({ action: 'block', hookId: 'protected-paths', reason: 'diff touches protected paths: infra/main.bicep' });
  });
});

describe('guardAgentRunner', () => {
  it('should return the same runner when no persona registry is loaded', () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    expect(guardAgentRunner(runner, undefined, vi.fn())).toBe(runner);
  });
});
