import Database from 'better-sqlite3';
import fs from 'node:fs';
import type { ToolingConfig } from '../config/env';
import type { CommandRunner } from '../lib/run-command';
import { TemplateLoadError, type TemplateSet } from '../templates/load';

export interface CheckResult {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

export interface SqliteProbe {
  version: string;
  matches: number;
}

export interface DoctorDeps {
  runner: CommandRunner;
  sqliteProbe: () => SqliteProbe;
  pathExists: (target: string) => boolean;
  loadTemplates: (dir: string) => TemplateSet;
  cwd: string;
}

/** Default binary per runner id; the scripted runner has no binary, it reads a folder instead. */
const RUNNER_COMMANDS: Record<Exclude<ToolingConfig['AGENT_RUNNER'], 'scripted'>, { bin: string; versionArgs: string[] }> = {
  codex: { bin: 'codex', versionArgs: ['--version'] },
  'claude-code': { bin: 'claude', versionArgs: ['--version'] },
  scion: { bin: 'scion', versionArgs: ['version'] },
  hermes: { bin: 'hermes', versionArgs: ['--version'] },
};

const VCS_COMMANDS: Record<Exclude<ToolingConfig['VCS_PROVIDER'], 'none'>, { bin: string; versionArgs: string[] }> = {
  github: { bin: 'gh', versionArgs: ['--version'] },
  azure_devops: { bin: 'az', versionArgs: ['--version'] },
};

function firstLine(text: string): string {
  return text.trim().split('\n')[0]?.trim() ?? '';
}

export async function checkCommand(deps: DoctorDeps, name: string, bin: string, args: string[]): Promise<CheckResult> {
  const result = await deps.runner(bin, args, { cwd: deps.cwd, timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    const reason = /ENOENT/.test(result.stderr) ? `${bin} not found on PATH` : `${bin} exited with ${result.exitCode}: ${firstLine(result.stderr)}`;
    return { name, ok: false, required: true, detail: reason };
  }
  return { name, ok: true, required: true, detail: firstLine(result.stdout) || firstLine(result.stderr) || 'present' };
}

export function checkSqlite(deps: DoctorDeps): CheckResult {
  try {
    const probe = deps.sqliteProbe();
    const ok = probe.matches === 1;
    return { name: 'sqlite-fts5', ok, required: true, detail: ok ? `sqlite ${probe.version}, fts5 MATCH returned 1 row` : `sqlite ${probe.version}, fts5 MATCH returned ${probe.matches} rows, expected 1` };
  } catch (error) {
    return { name: 'sqlite-fts5', ok: false, required: true, detail: error instanceof Error ? error.message : 'unknown error' };
  }
}

export async function checkRunner(config: ToolingConfig, deps: DoctorDeps, name = `runner:${config.AGENT_RUNNER}`): Promise<CheckResult> {
  if (config.AGENT_RUNNER === 'scripted') {
    const dir = config.AGENT_RUNNER_SCRIPT_DIR;
    const ok = dir !== undefined && deps.pathExists(dir);
    return { name, ok, required: true, detail: ok ? `script dir ${dir}` : 'AGENT_RUNNER_SCRIPT_DIR is unset or missing' };
  }
  const command = RUNNER_COMMANDS[config.AGENT_RUNNER];
  return checkCommand(deps, name, config.AGENT_RUNNER_BIN ?? command.bin, command.versionArgs);
}

/** Only the VCS CLI the config selects is checked, so a VCS_PROVIDER=none image needs neither gh nor az. */
export async function runDoctor(config: ToolingConfig, deps: DoctorDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [
    { name: 'node', ok: true, required: true, detail: process.version },
    await checkCommand(deps, 'git', 'git', ['--version']),
  ];
  if (config.VCS_PROVIDER !== 'none') {
    const vcs = VCS_COMMANDS[config.VCS_PROVIDER];
    results.push(await checkCommand(deps, `vcs:${config.VCS_PROVIDER}`, vcs.bin, vcs.versionArgs));
  }
  results.push(await checkRunner(config, deps));
  const roleRunners = [['implement', config.AGENT_RUNNER_IMPLEMENT], ['repair', config.AGENT_RUNNER_REPAIR], ['review', config.AGENT_RUNNER_REVIEW]] as const;
  for (const [role, id] of roleRunners) {
    if (id === undefined || id === config.AGENT_RUNNER) continue;
    results.push(await checkRunner({ ...config, AGENT_RUNNER: id, AGENT_RUNNER_BIN: undefined }, deps, `runner:${role}:${id}`));
  }
  results.push(checkRepository(config, deps));
  results.push(checkSqlite(deps));
  if (config.TICKET_TEMPLATE_DIR !== undefined) results.push(checkTemplates(config.TICKET_TEMPLATE_DIR, deps));
  return results;
}

/**
 * The factory works inside REPO_PATH. A missing folder is fine when REPO_URL is set (it is cloned on first start);
 * otherwise every run fails later with a confusing message, so the doctor says it first.
 */
export function checkRepository(config: Pick<ToolingConfig, 'REPO_PATH' | 'REPO_URL'>, deps: Pick<DoctorDeps, 'pathExists'>): CheckResult {
  const path = config.REPO_PATH;
  if (deps.pathExists(`${path}/.git`)) return { name: 'repository', ok: true, required: true, detail: `${path} is a git clone` };
  if (config.REPO_URL !== undefined) return { name: 'repository', ok: true, required: true, detail: `${path} will be cloned from REPO_URL on first start` };
  const exists = deps.pathExists(path);
  return { name: 'repository', ok: false, required: true, detail: exists ? `${path} exists but is not a git clone, and REPO_URL is not set` : `${path} does not exist, and REPO_URL is not set so it cannot be cloned` };
}

/** The gateway refuses to start on a bad template set, so the doctor reports it first. */
export function checkTemplates(dir: string, deps: Pick<DoctorDeps, 'loadTemplates'>): CheckResult {
  try {
    const kinds = Object.keys(deps.loadTemplates(dir)).sort();
    return { name: 'ticket-templates', ok: true, required: true, detail: `${dir}: ${kinds.join(', ')}` };
  } catch (error) {
    const detail = error instanceof TemplateLoadError ? error.issues.join('; ') : error instanceof Error ? error.message : 'unknown error';
    return { name: 'ticket-templates', ok: false, required: true, detail };
  }
}

export function formatReport(results: CheckResult[]): string {
  const width = Math.max(...results.map((result) => result.name.length));
  return results.map((result) => `${result.ok ? 'ok  ' : 'FAIL'}  ${result.name.padEnd(width)}  ${result.detail}`).join('\n');
}

export function hasFailure(results: CheckResult[]): boolean {
  return results.some((result) => result.required && !result.ok);
}

/** A real FTS5 round trip: create, insert, MATCH. Loading the addon alone would not prove FTS5 is compiled in. */
export function probeSqliteFts5(): SqliteProbe {
  const db = new Database(':memory:');
  try {
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(body); INSERT INTO probe(body) VALUES ('worktree verify heal'), ('unrelated row');");
    const version = db.prepare<[], { version: string }>('SELECT sqlite_version() AS version').get()?.version ?? 'unknown';
    const matches = db.prepare<[string], { hits: number }>('SELECT count(*) AS hits FROM probe WHERE probe MATCH ?').get('heal')?.hits ?? 0;
    return { version, matches };
  } finally {
    db.close();
  }
}

export const realPathExists = (target: string): boolean => fs.existsSync(target);
