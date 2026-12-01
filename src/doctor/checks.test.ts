import { describe, expect, it, vi } from 'vitest';
import type { ToolingConfig } from '../config/env';
import type { CommandRunner, RunResult } from '../lib/run-command';
import { checkRepository, formatReport, hasFailure, probeSqliteFts5, runDoctor, type DoctorDeps } from './checks';
import { makeMockTicketTemplate } from '../templates/__mocks__/makeMockTicketTemplate.mock';
import { TemplateLoadError } from '../templates/load';

const FOUND: RunResult = { exitCode: 0, stdout: 'tool 1.2.3\nextra line', stderr: '' };
const MISSING: RunResult = { exitCode: 1, stdout: '', stderr: '\nspawn gh ENOENT' };

function makeDeps(responses: Record<string, RunResult>, overrides: Partial<Omit<DoctorDeps, 'runner'>> = {}) {
  const runner = vi.fn<CommandRunner>(async (command) => responses[command] ?? MISSING);
  const deps: DoctorDeps = { runner, sqliteProbe: () => ({ version: '3.50.0', matches: 1 }), pathExists: () => true, loadTemplates: () => ({}), cwd: '/tmp', ...overrides };
  return { ...deps, runner };
}

function tooling(overrides: Partial<ToolingConfig>): ToolingConfig {
  return { AGENT_RUNNER: 'codex', AGENT_RUNNER_BIN: undefined, AGENT_RUNNER_IMPLEMENT: undefined, AGENT_RUNNER_REPAIR: undefined, AGENT_RUNNER_REVIEW: undefined, AGENT_RUNNER_SCRIPT_DIR: undefined, VCS_PROVIDER: 'none', TICKET_TEMPLATE_DIR: undefined, REPO_PATH: './data/target-repo', REPO_URL: undefined, ...overrides };
}

describe('runDoctor', () => {
  it('should pass and skip every VCS CLI when VCS_PROVIDER is none', async () => {
    const deps = makeDeps({ git: FOUND, codex: FOUND });

    const results = await runDoctor(tooling({ AGENT_RUNNER: 'codex', VCS_PROVIDER: 'none' }), deps);

    expect(hasFailure(results)).toBe(false);
    expect(deps.runner.mock.calls.map(([command]) => command)).toEqual(['git', 'codex']);
  });

  it('should fail naming gh when github is selected and gh is not on PATH', async () => {
    const deps = makeDeps({ git: FOUND, codex: FOUND });

    const results = await runDoctor(tooling({ AGENT_RUNNER: 'codex', VCS_PROVIDER: 'github' }), deps);

    expect(hasFailure(results)).toBe(true);
    expect(results[2]).toEqual({ name: 'vcs:github', ok: false, required: true, detail: 'gh not found on PATH' });
  });

  it('should check az and not gh when azure_devops is selected', async () => {
    const deps = makeDeps({ git: FOUND, az: FOUND, codex: FOUND });

    await runDoctor(tooling({ AGENT_RUNNER: 'codex', VCS_PROVIDER: 'azure_devops' }), deps);

    expect(deps.runner.mock.calls.map(([command]) => command)).toEqual(['git', 'az', 'codex']);
  });

  it('should use AGENT_RUNNER_BIN when it is set', async () => {
    const deps = makeDeps({ git: FOUND, '/opt/bin/scion': FOUND });

    const results = await runDoctor(tooling({ AGENT_RUNNER: 'scion', AGENT_RUNNER_BIN: '/opt/bin/scion', VCS_PROVIDER: 'none' }), deps);

    expect(results[2]).toEqual({ name: 'runner:scion', ok: true, required: true, detail: 'tool 1.2.3' });
  });

  it('should fail the scripted runner when its folder is missing', async () => {
    const deps = makeDeps({ git: FOUND }, { pathExists: () => false });

    const results = await runDoctor(tooling({ AGENT_RUNNER: 'scripted', AGENT_RUNNER_SCRIPT_DIR: '/nope', VCS_PROVIDER: 'none' }), deps);

    expect(results[2]).toEqual({ name: 'runner:scripted', ok: false, required: true, detail: 'AGENT_RUNNER_SCRIPT_DIR is unset or missing' });
  });

  it('should fail when the FTS5 probe throws', async () => {
    const deps = makeDeps({ git: FOUND, codex: FOUND }, {
      sqliteProbe: () => {
        throw new Error('no such module: fts5');
      },
    });

    const results = await runDoctor(tooling({ AGENT_RUNNER: 'codex', VCS_PROVIDER: 'none' }), deps);

    expect(results[4]).toEqual({ name: 'sqlite-fts5', ok: false, required: true, detail: 'no such module: fts5' });
  });

  it('should skip the template check when TICKET_TEMPLATE_DIR is unset', async () => {
    const deps = makeDeps({ git: FOUND, codex: FOUND });

    const results = await runDoctor(tooling({}), deps);

    expect(results.map((result) => result.name)).toEqual(['node', 'git', 'runner:codex', 'repository', 'sqlite-fts5']);
  });

  it('should list the loaded kinds when the template folder is valid', async () => {
    const deps = makeDeps({ git: FOUND, codex: FOUND }, { loadTemplates: () => ({ signal: makeMockTicketTemplate({ kind: 'signal' }), ticket: makeMockTicketTemplate() }) });

    const results = await runDoctor(tooling({ TICKET_TEMPLATE_DIR: './templates' }), deps);

    expect(results[5]).toEqual({ name: 'ticket-templates', ok: true, required: true, detail: './templates: signal, ticket' });
  });

  it('should fail naming each problem when a template file is invalid', async () => {
    const deps = makeDeps(
      { git: FOUND, codex: FOUND },
      {
        loadTemplates: () => {
          throw new TemplateLoadError(['ticket.json: is not valid JSON']);
        },
      },
    );

    const results = await runDoctor(tooling({ TICKET_TEMPLATE_DIR: './templates' }), deps);

    expect(results[5]).toEqual({ name: 'ticket-templates', ok: false, required: true, detail: 'ticket.json: is not valid JSON' });
  });
});

describe('runDoctor role runners', () => {
  it('should check no extra runner when no role setting is given', async () => {
    const results = await runDoctor(tooling({}), makeDeps({ git: FOUND, codex: FOUND }));

    expect(results.map((result) => result.name)).toEqual(['node', 'git', 'runner:codex', 'repository', 'sqlite-fts5']);
  });

  it('should check the reviewer runner binary when the review role has its own runner', async () => {
    const results = await runDoctor(tooling({ AGENT_RUNNER_REVIEW: 'claude-code' }), makeDeps({ git: FOUND, codex: FOUND, claude: FOUND }));

    expect(results.find((result) => result.name === 'runner:review:claude-code')).toEqual({ name: 'runner:review:claude-code', ok: true, required: true, detail: 'tool 1.2.3' });
  });

  it('should fail and name the role when the reviewer runner binary is missing', async () => {
    const results = await runDoctor(tooling({ AGENT_RUNNER_REVIEW: 'claude-code' }), makeDeps({ git: FOUND, codex: FOUND }));

    expect(results.find((result) => result.name === 'runner:review:claude-code')).toMatchObject({ ok: false, detail: 'claude not found on PATH' });
  });

  it('should not use the main runner binary override when it checks a role runner', async () => {
    const deps = makeDeps({ git: FOUND, '/opt/codex-custom': FOUND, claude: FOUND });

    await runDoctor(tooling({ AGENT_RUNNER_BIN: '/opt/codex-custom', AGENT_RUNNER_REPAIR: 'claude-code' }), deps);

    expect(deps.runner.mock.calls.map(([command]) => command)).toEqual(['git', '/opt/codex-custom', 'claude']);
  });

  it('should check a role runner only once when it differs from the main runner', async () => {
    const results = await runDoctor(tooling({ AGENT_RUNNER_REVIEW: 'codex' }), makeDeps({ git: FOUND, codex: FOUND }));

    expect(results.map((result) => result.name)).toEqual(['node', 'git', 'runner:codex', 'repository', 'sqlite-fts5']);
  });
});

describe('formatReport', () => {
  it('should mark failures with FAIL when a check is not ok', () => {
    expect(formatReport([{ name: 'git', ok: false, required: true, detail: 'git not found on PATH' }])).toBe('FAIL  git  git not found on PATH');
  });
});

describe('probeSqliteFts5', () => {
  it('should return exactly one MATCH hit when FTS5 is compiled into the addon', () => {
    expect(probeSqliteFts5().matches).toBe(1);
  });
});

describe('checkRepository', () => {
  const exists = (paths: string[]) => ({ pathExists: (target: string) => paths.includes(target) });

  it('should pass when the folder is a git clone', () => {
    expect(checkRepository({ REPO_PATH: '/work/repo', REPO_URL: undefined }, exists(['/work/repo', '/work/repo/.git']))).toEqual({ name: 'repository', ok: true, required: true, detail: '/work/repo is a git clone' });
  });

  it('should pass and say it will clone when the folder is missing but REPO_URL is set', () => {
    expect(checkRepository({ REPO_PATH: '/work/repo', REPO_URL: 'https://example.invalid/r.git' }, exists([]))).toEqual({ name: 'repository', ok: true, required: true, detail: '/work/repo will be cloned from REPO_URL on first start' });
  });

  it('should fail and say the folder does not exist when it is missing and REPO_URL is not set', () => {
    expect(checkRepository({ REPO_PATH: '/work/repo', REPO_URL: undefined }, exists([]))).toEqual({ name: 'repository', ok: false, required: true, detail: '/work/repo does not exist, and REPO_URL is not set so it cannot be cloned' });
  });

  it('should fail and say it is not a clone when the folder exists without .git and REPO_URL is not set', () => {
    expect(checkRepository({ REPO_PATH: '/work/repo', REPO_URL: undefined }, exists(['/work/repo']))).toEqual({ name: 'repository', ok: false, required: true, detail: '/work/repo exists but is not a git clone, and REPO_URL is not set' });
  });
});
