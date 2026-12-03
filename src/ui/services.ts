import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ConfigError } from '../config/env';
import { redactText } from '../events/redact';
import { effectiveEnv, readEnvFile } from '../cli/env-file';
import { layerDefinition } from '../definition/apply';
import { definitionFindings } from '../cli/definition-findings';
import { listSettings } from '../cli/settings';

export const SERVICE_IDS = ['gateway'] as const;
export type ServiceId = (typeof SERVICE_IDS)[number];

export type ServiceState = 'stopped' | 'starting' | 'running' | 'stopping' | 'exited' | 'external';

export interface ServiceStatus {
  id: ServiceId;
  state: ServiceState;
  pid?: number;
  startedAt?: string;
  /** Set once the program has ended, so a crash is not mistaken for a stop. */
  exitCode?: number | null;
  signal?: string | null;
}

export interface LaunchSpec {
  command: string;
  args: string[];
  cwd: string;
}

export type Spawner = (spec: LaunchSpec, env: NodeJS.ProcessEnv) => ChildProcess;

/** Sends a signal to the program and everything it started. The program leads its own process group, so a wrapper such as `tsx` can not leave the real server running. */
export type Signaller = (child: ChildProcess, signal: NodeJS.Signals) => void;

export const signalGroup: Signaller = (child, signal) => {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
};

/** What a refused request looks like: a reason and a line to follow. */
export class ServiceRefusal extends Error {
  constructor(
    message: string,
    readonly fix: string,
    readonly status: 404 | 409 | 422 = 409,
  ) {
    super(message);
    this.name = 'ServiceRefusal';
  }
}

const LOG_LINES = 200;
const LOG_LINE_CHARS = 500;
const STOP_GRACE_MS = 10_000;

/**
 * The program that runs the gateway: the TypeScript source through `tsx` when the checkout has it, else the built
 * bundle. Fixed words only; nothing from the request reaches the command line.
 */
export function gatewayLaunch(root: string): LaunchSpec | undefined {
  const tsx = path.join(root, 'node_modules', '.bin', 'tsx');
  const source = path.join(root, 'src', 'gateway', 'index.ts');
  if (fs.existsSync(tsx) && fs.existsSync(source)) return { command: tsx, args: ['src/gateway/index.ts'], cwd: root };
  const built = path.join(root, 'dist', 'gateway', 'index.js');
  if (fs.existsSync(built)) return { command: process.execPath, args: ['dist/gateway/index.js'], cwd: root };
  return undefined;
}

interface Entry {
  child?: ChildProcess;
  status: ServiceStatus;
  log: string[];
  stopTimer?: NodeJS.Timeout;
}

/**
 * Starts and stops the factory's own programs for the UI. A program is a child of the UI process: when the UI ends,
 * it is stopped too. Output is kept in a short, masked buffer.
 */
export class ServiceManager {
  private readonly entries = new Map<ServiceId, Entry>();

  constructor(
    private readonly launchFor: (id: ServiceId) => LaunchSpec | undefined,
    private readonly spawnImpl: Spawner = (spec, env) => nodeSpawn(spec.command, spec.args, { cwd: spec.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }),
    private readonly graceMs: number = STOP_GRACE_MS,
    private readonly signal: Signaller = signalGroup,
  ) {}

  private entry(id: ServiceId): Entry {
    let found = this.entries.get(id);
    if (found === undefined) {
      found = { status: { id, state: 'stopped' }, log: [] };
      this.entries.set(id, found);
    }
    return found;
  }

  status(id: ServiceId): ServiceStatus {
    return { ...this.entry(id).status };
  }

  list(): ServiceStatus[] {
    return SERVICE_IDS.map((id) => this.status(id));
  }

  logTail(id: ServiceId): string[] {
    return [...this.entry(id).log];
  }

  private appendLog(entry: Entry, chunk: string): void {
    for (const raw of chunk.split('\n')) {
      const line = redactText(raw.trimEnd()).slice(0, LOG_LINE_CHARS);
      if (line === '') continue;
      entry.log.push(line);
    }
    if (entry.log.length > LOG_LINES) entry.log.splice(0, entry.log.length - LOG_LINES);
  }

  /** Starts the program with the given settings. Refuses when it is already running or cannot be found. */
  start(id: ServiceId, env: NodeJS.ProcessEnv): ServiceStatus {
    const entry = this.entry(id);
    if (entry.status.state === 'starting' || entry.status.state === 'running' || entry.status.state === 'stopping') {
      throw new ServiceRefusal(`the ${id} is already ${entry.status.state} from this page`, 'Press Stop first, or use Restart.');
    }
    const spec = this.launchFor(id);
    if (spec === undefined) throw new ServiceRefusal(`cannot find a program to start the ${id}`, 'npm run build   # or install the dependencies with: npm ci', 422);
    entry.log = [];
    const child = this.spawnImpl(spec, env);
    entry.child = child;
    entry.status = { id, state: 'starting', ...(child.pid === undefined ? {} : { pid: child.pid }), startedAt: new Date().toISOString() };
    child.stdout?.on('data', (data: Buffer) => this.appendLog(entry, String(data)));
    child.stderr?.on('data', (data: Buffer) => this.appendLog(entry, String(data)));
    child.once('spawn', () => {
      if (entry.child === child && entry.status.state === 'starting') entry.status = { ...entry.status, state: 'running' };
    });
    child.once('error', (error) => {
      this.appendLog(entry, `could not start: ${error.message}`);
      if (entry.child === child) {
        entry.child = undefined;
        entry.status = { id, state: 'exited', exitCode: null, signal: null };
      }
    });
    child.once('exit', (code, signal) => {
      clearTimeout(entry.stopTimer);
      if (entry.child !== child) return;
      const askedToStop = entry.status.state === 'stopping';
      entry.child = undefined;
      entry.status = askedToStop ? { id, state: 'stopped' } : { id, state: 'exited', exitCode: code, signal };
    });
    return this.status(id);
  }

  /** Asks the program to finish, and kills it if it has not ended after the grace time. */
  stop(id: ServiceId): Promise<ServiceStatus> {
    const entry = this.entry(id);
    const child = entry.child;
    if (child === undefined) return Promise.resolve(this.status(id));
    return new Promise((resolve) => {
      entry.status = { ...entry.status, state: 'stopping' };
      child.once('exit', () => resolve(this.status(id)));
      this.signal(child, 'SIGTERM');
      entry.stopTimer = setTimeout(() => this.signal(child, 'SIGKILL'), this.graceMs);
      entry.stopTimer.unref();
    });
  }

  /** For process exit: ends every running program without waiting. */
  killAll(): void {
    for (const entry of this.entries.values()) if (entry.child !== undefined) this.signal(entry.child, 'SIGTERM');
  }
}

/** Names a child program needs from the shell to run at all. Everything else it gets comes from the settings. */
const SYSTEM_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'SHELL', 'NODE_OPTIONS'];

/**
 * What the gateway is started with: the factory's own settings from the settings file, then from the shell on top (the order the CLI uses everywhere), plus the few
 * system variables a program needs. Any other shell variable is not passed on. Throws ServiceRefusal with the first
 * problem the same checks would report, so the page can show the usual Fix.
 */
export function gatewayEnv(envFile: string, cwd: string, shell: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  // The gateway layers FACTORY_DEFINITION itself, so it is handed the settings without it and checked with it.
  const merged = effectiveEnv(readEnvFile(envFile), shell);
  const layer = layerDefinition(merged, cwd);
  const [definitionProblem] = definitionFindings(layer, shell).problems;
  if (definitionProblem !== undefined) throw new ServiceRefusal(definitionProblem.message, definitionProblem.fix, 422);
  try {
    loadConfig(layer.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    const first = error.issues[0] ?? 'the settings are not valid';
    const missingSecret = /WEBHOOK_SECRET/.test(first);
    throw new ServiceRefusal(first, missingSecret ? 'export WEBHOOK_SECRET=...   # a secret is never typed into this page: set it in the shell that starts `factory ui`, then start it again' : 'npm run factory -- config check', 422);
  }
  const known = new Set(listSettings().map((setting) => setting.name));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(merged)) if (value !== undefined && known.has(name)) env[name] = value;
  for (const name of SYSTEM_ENV) if (shell[name] !== undefined) env[name] = shell[name];
  /** Without this the gateway would load `.env` from its own folder instead of the file the person picked. */
  env.FACTORY_ENV_FILE = path.resolve(cwd, envFile);
  /** The gateway starts in the factory's own folder, so a relative definition path is made absolute here. */
  if (layer.state === 'loaded') env.FACTORY_DEFINITION = layer.file;
  return env;
}
