import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { runCommand } from '../../lib/run-command';
import { defaultPersonasDir, loadPersonas } from '../../personas/loader';
import { AGENT_RUN_OK, type AgentRequest } from '../../ports/agent-runner';
import { changedBetween, createGitSnapshot, createRefusedWorkSaver, parsePorcelainZ, withPersonaGuard, type WorktreeSnapshot } from './persona-guard';

const REGISTRY = loadPersonas({ defaultsDir: defaultPersonasDir() });
const REQUEST: AgentRequest = { agentName: 'agent-proj-1', taskInstruction: 'fix it', workspacePath: '/w', tier: 'low' };
const CLEAN: WorktreeSnapshot = new Map();

function snapshots(...states: WorktreeSnapshot[]) {
  const fn = vi.fn<(workspacePath: string) => Promise<WorktreeSnapshot>>();
  for (const state of states) fn.mockResolvedValueOnce(state);
  return fn;
}

describe('withPersonaGuard', () => {
  it('should run the request unchanged and take no snapshot when no persona is named', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);
    const snapshot = snapshots();

    await withPersonaGuard(runner, { registry: REGISTRY, snapshot })(REQUEST);

    expect(runner).toHaveBeenCalledWith(REQUEST);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it('should pass the persona tool list to the runner when a persona is named', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    await withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots(CLEAN, CLEAN) })({ ...REQUEST, persona: 'coder' });

    expect(runner).toHaveBeenCalledWith({ ...REQUEST, persona: 'coder', allowedTools: ['read-file', 'write-file', 'search-code', 'run-verify'], taskInstruction: expect.stringMatching(/fix it$/) });
  });

  it('should refuse a plan run before it starts when the persona lists write-file', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    const result = await withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots() })({ ...REQUEST, role: 'plan', persona: 'coder' });

    expect(result).toEqual({ status: 'policy_refused', reason: 'persona coder lists write-file, so it cannot do a read-only plan run' });
    expect(runner).not.toHaveBeenCalled();
  });

  it('should refuse a plan run when it changed a file its policy would otherwise allow', async () => {
    const run = withPersonaGuard(vi.fn(async () => AGENT_RUN_OK), { registry: REGISTRY, snapshot: snapshots(CLEAN, new Map([['src/greet.ts', 'a']])) });

    await expect(run({ ...REQUEST, role: 'plan', persona: 'planner' })).resolves.toEqual({ status: 'policy_refused', reason: 'persona planner changed files during a read-only plan run: src/greet.ts' });
  });

  it('should resolve when every changed file is inside the persona policy', async () => {
    const run = withPersonaGuard(vi.fn(async () => AGENT_RUN_OK), { registry: REGISTRY, snapshot: snapshots(CLEAN, new Map([['src/greet.ts', 'a']])) });

    await expect(run({ ...REQUEST, persona: 'coder' })).resolves.toEqual({ status: 'ok' });
  });

  it('should return a policy refusal naming the file when the run changed a denied path', async () => {
    const run = withPersonaGuard(vi.fn(async () => AGENT_RUN_OK), { registry: REGISTRY, snapshot: snapshots(CLEAN, new Map([['infra/main.bicep', 'a']])) });

    await expect(run({ ...REQUEST, persona: 'coder' })).resolves.toEqual({ status: 'policy_refused', reason: 'persona coder changed files outside its policy: infra/main.bicep' });
  });

  it('should return the policy refusal rather than the failure when a failed run also changed a denied path', async () => {
    const failed = vi.fn(async () => ({ status: 'failed' as const, reason: 'codex exec exited with 1', retryable: true }));
    const run = withPersonaGuard(failed, { registry: REGISTRY, snapshot: snapshots(CLEAN, new Map([['infra/main.bicep', 'a']])) });

    await expect(run({ ...REQUEST, persona: 'coder' })).resolves.toEqual({ status: 'policy_refused', reason: 'persona coder changed files outside its policy: infra/main.bicep' });
  });

  it('should pass the runner failure through when every changed file is inside the policy', async () => {
    const failed = vi.fn(async () => ({ status: 'failed' as const, reason: 'codex exec exited with 1', retryable: true }));
    const run = withPersonaGuard(failed, { registry: REGISTRY, snapshot: snapshots(CLEAN, CLEAN) });

    await expect(run({ ...REQUEST, persona: 'coder' })).resolves.toEqual({ status: 'failed', reason: 'codex exec exited with 1', retryable: true });
  });

  it('should ignore files that were already changed before the run when their content did not move', async () => {
    const earlier: WorktreeSnapshot = new Map([['package-lock.json', 'same']]);
    const run = withPersonaGuard(vi.fn(async () => AGENT_RUN_OK), { registry: REGISTRY, snapshot: snapshots(earlier, earlier) });

    await expect(run({ ...REQUEST, persona: 'fixer' })).resolves.toEqual({ status: 'ok' });
  });

  it('should refuse before the runner starts when the persona is unknown', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    await expect(withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots() })({ ...REQUEST, persona: 'ghost' })).rejects.toThrow('unknown persona ghost');
    expect(runner).not.toHaveBeenCalled();
  });
});

describe('changedBetween', () => {
  it('should list added, edited and removed paths when the snapshots differ', () => {
    const before: WorktreeSnapshot = new Map([
      ['src/kept.ts', 'a'],
      ['src/edited.ts', 'a'],
      ['src/removed.ts', 'a'],
    ]);
    const after: WorktreeSnapshot = new Map([
      ['src/kept.ts', 'a'],
      ['src/edited.ts', 'b'],
      ['src/added.ts', 'a'],
    ]);

    expect(changedBetween(before, after)).toEqual(['src/added.ts', 'src/edited.ts', 'src/removed.ts']);
  });
});

describe('parsePorcelainZ', () => {
  it('should return both paths when an entry is a rename', () => {
    expect(parsePorcelainZ(' M src/a.ts\0R  src/new.ts\0infra/old.ts\0?? docs/x.md\0')).toEqual(['src/a.ts', 'src/new.ts', 'infra/old.ts', 'docs/x.md']);
  });
});

describe('createGitSnapshot', () => {
  it('should fingerprint new and edited files when run in a real git worktree', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-'));
    await runCommand('git', ['init', '-q'], { cwd: root });
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'new.ts'), 'x');

    const snapshot = await createGitSnapshot(runCommand)(root);

    expect([...snapshot.keys()]).toEqual(['src/new.ts']);
    fs.rmSync(root, { recursive: true, force: true });
  });
});

describe('createRefusedWorkSaver', () => {
  const silent = { info: vi.fn(), warn: vi.fn() };

  async function worktreeWithChange(file: string, content: string): Promise<string> {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'refused-'));
    await runCommand('git', ['init', '-q'], { cwd: root });
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
    return root;
  }

  it('should write the refused edit to a private patch file when the worktree has changes', async () => {
    const root = await worktreeWithChange('infra/main.bicep', 'param x string');
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'patches-'));

    const saved = await createRefusedWorkSaver(runCommand, folder, silent)({ workspacePath: root, agentName: 'agent-proj-1', persona: 'coder', files: ['infra/main.bicep'] });

    expect(fs.readFileSync(saved as string, 'utf8')).toContain('+param x string');
    expect(fs.statSync(saved as string).mode & 0o777).toBe(0o600);
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('should return nothing and not throw when the worktree is not a git repository', async () => {
    const notGit = fs.mkdtempSync(path.join(os.tmpdir(), 'notgit-'));

    const saved = await createRefusedWorkSaver(runCommand, path.join(notGit, 'out'), silent)({ workspacePath: notGit, agentName: 'a', persona: 'coder', files: [] });

    expect(saved).toBeUndefined();
    fs.rmSync(notGit, { recursive: true, force: true });
  });

  it('should keep the refusal and save the patch when a run changed a denied path', async () => {
    const save = vi.fn(async () => '/patches/x.patch');
    const run = withPersonaGuard(vi.fn(async () => AGENT_RUN_OK), { registry: REGISTRY, snapshot: snapshots(CLEAN, new Map([['infra/main.bicep', 'a']])), saveRefusedWork: save });

    await expect(run({ ...REQUEST, persona: 'coder' })).resolves.toEqual({ status: 'policy_refused', reason: 'persona coder changed files outside its policy: infra/main.bicep' });
    expect(save).toHaveBeenCalledWith({ workspacePath: '/w', agentName: 'agent-proj-1', persona: 'coder', files: ['infra/main.bicep'] });
  });

  it('should not save anything when every changed file is inside the policy', async () => {
    const save = vi.fn(async () => '/patches/x.patch');
    const run = withPersonaGuard(vi.fn(async () => AGENT_RUN_OK), { registry: REGISTRY, snapshot: snapshots(CLEAN, new Map([['src/greet.ts', 'a']])), saveRefusedWork: save });

    await run({ ...REQUEST, persona: 'coder' });

    expect(save).not.toHaveBeenCalled();
  });
});

describe('withPersonaGuard persona prompt', () => {
  const coder = REGISTRY.get('coder');

  it('should put the persona prompt before the task so the agent is told its role', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    await withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots(CLEAN, CLEAN) })({ ...REQUEST, persona: 'coder' });

    const sent = (runner.mock.calls[0] as unknown as [AgentRequest])[0].taskInstruction;
    expect(sent).toBe(`${coder?.prompt}\n\n---\n\nfix it`);
  });

  it('should keep the task text last and unchanged', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    await withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots(CLEAN, CLEAN) })({ ...REQUEST, persona: 'coder', taskInstruction: 'Ticket T-1: do the thing' });

    expect((runner.mock.calls[0] as unknown as [AgentRequest])[0].taskInstruction.endsWith('Ticket T-1: do the thing')).toBe(true);
  });

  it('should send the task unchanged when no persona is named', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);

    await withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots() })(REQUEST);

    expect((runner.mock.calls[0] as unknown as [AgentRequest])[0].taskInstruction).toBe('fix it');
  });

  it('should not add the persona prompt twice when the task already starts with it', async () => {
    const runner = vi.fn(async () => AGENT_RUN_OK);
    const already = `${coder?.prompt}\n\n---\n\nfix it`;

    await withPersonaGuard(runner, { registry: REGISTRY, snapshot: snapshots(CLEAN, CLEAN) })({ ...REQUEST, persona: 'coder', taskInstruction: already });

    expect((runner.mock.calls[0] as unknown as [AgentRequest])[0].taskInstruction).toBe(already);
  });
});
