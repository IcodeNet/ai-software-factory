import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CommandRunner } from '../../lib/run-command';
import { runOrThrow } from '../../lib/run-command';
import { createPersonaGuard } from '../../personas/guard';
import type { EnforcedPersonaRegistry } from '../../personas/loader';
import type { AgentRunnerPort } from '../../ports/agent-runner';

/** Repo-relative path -> content fingerprint for every file git reports as changed, new or deleted. */
export type WorktreeSnapshot = ReadonlyMap<string, string>;

export type SnapshotWorktree = (workspacePath: string) => Promise<WorktreeSnapshot>;

/** Rename and copy entries carry a second path (the source) in the next NUL-separated field. */
export function parsePorcelainZ(output: string): string[] {
  const fields = output.split('\0').filter((field) => field.length > 0);
  const paths: string[] = [];
  for (let index = 0; index < fields.length; index++) {
    const field = fields[index] as string;
    const status = field.slice(0, 2);
    paths.push(field.slice(3));
    if (status.includes('R') || status.includes('C')) {
      index += 1;
      const source = fields[index];
      if (source !== undefined) paths.push(source);
    }
  }
  return [...new Set(paths)];
}

function fingerprint(file: string): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return 'absent';
  if (stat.isSymbolicLink()) return `link:${fs.readlinkSync(file)}`;
  if (!stat.isFile()) return 'not-a-file';
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Reads `git status` in the worktree, read-only. Files git ignores are not listed, so the check cannot see an edit
 * to an ignored path such as a local `.env`.
 */
export function createGitSnapshot(runner: CommandRunner): SnapshotWorktree {
  return async (workspacePath) => {
    const result = await runOrThrow(runner, 'git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: workspacePath, env: { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0' }, timeoutMs: 60_000 });
    return new Map(parsePorcelainZ(result.stdout).map((file) => [file, fingerprint(path.join(workspacePath, file))]));
  };
}

/** Paths whose state differs between the two snapshots, so a fixer is not blamed for files an earlier run changed. */
export function changedBetween(before: WorktreeSnapshot, after: WorktreeSnapshot): string[] {
  const paths = new Set([...before.keys(), ...after.keys()]);
  return [...paths].filter((file) => before.get(file) !== after.get(file)).sort();
}

export interface RefusedWork {
  workspacePath: string;
  agentName: string;
  persona: string;
  files: readonly string[];
}

/** Keeps a refused run's edit somewhere a person can read it. Returns the saved path, or undefined when nothing was saved. */
export type SaveRefusedWork = (work: RefusedWork) => Promise<string | undefined>;

export interface PersonaGuardOptions {
  registry: EnforcedPersonaRegistry;
  snapshot: SnapshotWorktree;
  saveRefusedWork?: SaveRefusedWork;
}

export interface RefusedWorkLogger {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

const MAX_PATCH_BYTES = 5 * 1024 * 1024;

/**
 * Writes the refused edit as a patch file in a private local folder. It is never committed or pushed: the edit may
 * touch a path such as a CI file, and a push could run it. A failure here is logged and never changes the refusal.
 */
export function createRefusedWorkSaver(runner: CommandRunner, directory: string, logger: RefusedWorkLogger): SaveRefusedWork {
  return async (work) => {
    try {
      const env = { PATH: process.env.PATH, GIT_TERMINAL_PROMPT: '0' };
      await runOrThrow(runner, 'git', ['add', '-A'], { cwd: work.workspacePath, env, timeoutMs: 60_000 });
      const diff = await runOrThrow(runner, 'git', ['diff', '--cached', '--binary'], { cwd: work.workspacePath, env, timeoutMs: 60_000 });
      if (diff.stdout.length === 0 || diff.stdout.length > MAX_PATCH_BYTES) {
        logger.warn({ persona: work.persona, files: work.files, bytes: diff.stdout.length }, 'refused work not saved: patch is empty or too large');
        return undefined;
      }
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const safeName = work.agentName.replace(/[^A-Za-z0-9._-]/g, '_');
      const file = path.join(directory, `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeName}.patch`);
      fs.writeFileSync(file, diff.stdout, { mode: 0o600 });
      logger.info({ persona: work.persona, files: work.files, patch: file }, 'persona policy refused the run; edit saved locally, not pushed');
      return file;
    } catch (error) {
      logger.warn({ persona: work.persona, files: work.files, reason: error instanceof Error ? error.message : 'unknown' }, 'refused work could not be saved');
      return undefined;
    }
  };
}

const PERSONA_SEPARATOR = '\n\n---\n\n';

/** The persona text first, then the task, so the agent is told its role and limits before it reads the work. Never added twice. */
export function withPersonaPrompt(prompt: string, task: string): string {
  const header = `${prompt}${PERSONA_SEPARATOR}`;
  return task.startsWith(header) ? task : `${header}${task}`;
}

/**
 * Applies a persona to every agent run that names one. The persona's tools go to the runner, which maps them onto
 * its own switch when it has one. Coding CLIs write files themselves, so the files a run changed are checked after it
 * ends, and a run that touched a path outside the persona's policy returns `policy_refused`, even when the run
 * itself failed, so a failed run's out-of-policy edit is never kept for quarantine. An unknown persona id is a
 * configuration bug and still throws before the run. A request with no persona runs unchanged. A `plan` run is
 * read-only: it is refused before it starts when the persona may write files, and refused when it changed any file.
 */
export function withPersonaGuard(runner: AgentRunnerPort, options: PersonaGuardOptions): AgentRunnerPort {
  return async (request) => {
    if (request.persona === undefined) return runner(request);
    const guard = createPersonaGuard(options.registry, request.persona);
    if (request.role === 'plan' && guard.persona.allowedTools.includes('write-file')) return { status: 'policy_refused', reason: `persona ${request.persona} lists write-file, so it cannot do a read-only plan run` };
    const before = await options.snapshot(request.workspacePath);
    const result = await runner({ ...request, allowedTools: guard.persona.allowedTools, taskInstruction: withPersonaPrompt(guard.persona.prompt, request.taskInstruction) });
    const after = await options.snapshot(request.workspacePath);
    if (request.role === 'plan' && changedBetween(before, after).length > 0) return { status: 'policy_refused', reason: `persona ${request.persona} changed files during a read-only plan run: ${changedBetween(before, after).join(', ')}` };
    const decision = guard.checkChangedFiles(changedBetween(before, after));
    if (decision.allowed) return result;
    const files = changedBetween(before, after).filter((file) => !guard.checkFile(file).allowed);
    await options.saveRefusedWork?.({ workspacePath: request.workspacePath, agentName: request.agentName, persona: request.persona, files });
    return { status: 'policy_refused', reason: decision.reason };
  };
}
