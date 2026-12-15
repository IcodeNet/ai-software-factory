import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_RUN_OK, type AgentRequest, type AgentRunResult, type AgentRunnerPort, type AgentUsage } from '../../ports/agent-runner';
import { minimalEnv } from '../../lib/minimal-env';
import { parseClaudeStream, parseCodexJsonl, parseHermesUsage, type ParsedAgentOutput } from './agent-usage';
import type { AgentCommandResult, AgentCommandRunner, AgentRunOptions } from './stream-command';

/** What each tier's agent may know: an endpoint, a model, and its own key. Nothing else from the gateway. */
export interface TierEndpoint {
  provider: string;
  url: string;
  model: string;
  apiKey?: string;
}

export interface AgentRunnerSettings {
  bin?: string;
  timeoutMs: number;
  tiers: Record<'low' | 'high', TierEndpoint>;
  hubEndpoint?: string;
}

const STDERR_TAIL_CHARS = 500;
/** Most of an agent's final text a caller may ask for; the tail is kept because the answer comes last. */
export const CAPTURED_OUTPUT_CHARS = 20_000;

/** Maps how the process ended onto the port's result; the reason keeps the old CommandFailedError wording. */
export function toAgentRunResult(label: string, result: AgentCommandResult, timeoutMs: number): AgentRunResult {
  if (result.spawnFailed) return { status: 'failed', reason: `${label} could not start: ${result.stderr.trim().slice(-STDERR_TAIL_CHARS)}`, retryable: false, notStarted: true };
  if (result.timedOut) return { status: 'timed_out', reason: `${label} ran past ${timeoutMs}ms` };
  if (result.aborted) return { status: 'failed', reason: `${label} was stopped by the workflow`, retryable: false };
  if (result.exitCode !== 0) return { status: 'failed', reason: `${label} exited with ${result.exitCode}: ${result.stderr.slice(-STDERR_TAIL_CHARS)}`, retryable: true };
  return AGENT_RUN_OK;
}

/** How a runner turns its own stdout into the final text and the usage it reports. */
type ReadOutput = (stdout: string) => { text: string; usage?: AgentUsage };

const PLAIN_TEXT: ReadOutput = (stdout) => ({ text: stdout });

/** Adds who ran and which provider it was pointed at, so the price list can find the model. */
function withSource(parsed: ParsedAgentOutput, runner: string, provider: string): ReturnType<ReadOutput> {
  return parsed.usage === undefined ? { text: parsed.text } : { text: parsed.text, usage: { runner, provider, ...parsed.usage } };
}

async function runAgentCommand(runner: AgentCommandRunner, command: string, args: string[], request: AgentRequest, options: Omit<AgentRunOptions, 'onOutput' | 'signal'>, read: ReadOutput = PLAIN_TEXT): Promise<AgentRunResult> {
  const result = await runner(command, args, { ...options, onOutput: request.onOutput, signal: request.signal });
  const outcome = toAgentRunResult(`${command} ${args[0] ?? ''}`.trim(), result, options.timeoutMs ?? 0);
  if (outcome.status !== 'ok') return outcome;
  const { text, usage } = read(result.stdout);
  return { status: 'ok', ...(request.captureOutput ? { output: text.slice(-CAPTURED_OUTPUT_CHARS) } : {}), ...(usage === undefined ? {} : { usage }) };
}

export function baseEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...minimalEnv(env), LANG: 'C.UTF-8' };
}

/**
 * codex exec in OSS mode: Apache-2.0, runs as a child process in the worktree, talks to a local Ollama via
 * CODEX_OSS_BASE_URL. --oss, --local-provider, --sandbox, --skip-git-repo-check and -C were checked
 * against `codex exec --help` (codex-cli 0.163.0). `--json` prints JSON lines whose `turn.completed` carries the token
 * counts (codex reports no cost). A full edit run against a live model is unverified.
 */
export function codexArgs(request: AgentRequest, tier: TierEndpoint): string[] {
  return ['exec', '--oss', '--local-provider', 'ollama', '-m', tier.model, '--sandbox', codexSandbox(request), '--skip-git-repo-check', '--json', '-C', request.workspacePath, request.taskInstruction];
}

/**
 * codex exec has no per-tool allow-list, only a sandbox mode, so a persona without `write-file` gets the read-only
 * sandbox and every other tool id is left to the changed-file check.
 */
export function codexSandbox(request: Pick<AgentRequest, 'allowedTools'>): 'workspace-write' | 'read-only' {
  const readOnly = request.allowedTools !== undefined && !request.allowedTools.includes('write-file');
  return readOnly ? 'read-only' : 'workspace-write';
}

export function createCodexRunner(settings: AgentRunnerSettings, runner: AgentCommandRunner, env: NodeJS.ProcessEnv = process.env): AgentRunnerPort {
  return async (request) => {
    const tier = settings.tiers[request.tier];
    const read: ReadOutput = (stdout) => withSource(parseCodexJsonl(stdout, tier.model), 'codex', 'ollama');
    return runAgentCommand(runner, settings.bin ?? 'codex', codexArgs(request, tier), request, { cwd: request.workspacePath, env: { ...baseEnv(env), CODEX_OSS_BASE_URL: tier.url }, timeoutMs: settings.timeoutMs }, read);
  };
}

/**
 * Claude Code built-in tools per persona tool id. `read-diff` and `run-verify` map to nothing: the gateway hands the
 * diff over in the prompt and runs verification itself, so the agent gets no shell.
 */
const CLAUDE_TOOLS: Record<string, readonly string[]> = {
  'read-file': ['Read'],
  'write-file': ['Edit', 'Write'],
  'search-code': ['Grep', 'Glob'],
};

/** An empty string is `--tools ""`, which turns every built-in tool off, so a persona with no tools still gets a valid flag. */
export function claudeToolsArg(allowedTools: readonly string[]): string {
  return [...new Set(allowedTools.flatMap((tool) => CLAUDE_TOOLS[tool] ?? []))].join(',');
}

/**
 * Claude Code headless (`claude -p`): paid. Flags, including `--tools`, checked against `claude --help` (2.1.285); an
 * edit run is unverified. `stream-json` (which needs `--verbose`) prints a line per step, so the idle limit still sees
 * progress, and its last line holds the tokens and the agent's own cost.
 */
export function claudeCodeArgs(request: AgentRequest, tier: TierEndpoint): string[] {
  const tools = request.allowedTools === undefined ? [] : ['--tools', claudeToolsArg(request.allowedTools)];
  const session = request.session === undefined ? [] : [request.session.resume ? '--resume' : '--session-id', request.session.id];
  return ['-p', request.taskInstruction, '--permission-mode', 'acceptEdits', '--model', tier.model, '--output-format', 'stream-json', '--verbose', ...tools, ...session];
}

export function createClaudeCodeRunner(settings: AgentRunnerSettings, runner: AgentCommandRunner, env: NodeJS.ProcessEnv = process.env): AgentRunnerPort {
  return async (request) => {
    const tier = settings.tiers[request.tier];
    const read: ReadOutput = (stdout) => withSource(parseClaudeStream(stdout), 'claude-code', tier.provider);
    return runAgentCommand(
      runner,
      settings.bin ?? 'claude',
      claudeCodeArgs(request, tier),
      request,
      { cwd: request.workspacePath, env: { ...baseEnv(env), ANTHROPIC_API_KEY: tier.apiKey ?? '', ...(tier.url === '' ? {} : { ANTHROPIC_BASE_URL: tier.url }) }, timeoutMs: settings.timeoutMs },
      read,
    );
  };
}

/**
 * Scion: every agent runs through a hub in its own container (Docker/Podman/Kubernetes/Cloud Run).
 * Needs a reachable hub (SCION_HUB_ENDPOINT) and a container runtime; not run here. No tool allow-list switch is
 * known for `scion start`, so `allowedTools` is not passed on; the persona guard's changed-file check still applies.
 * Whether `scion start` streams the agent's output while it works is unverified, so an idle limit may only see the
 * hub's own messages. No usage report is known either, so each run is recorded as one unpriced call: the Cost screen
 * then marks the run `unknown` instead of showing it as free.
 */
export function createScionRunner(settings: AgentRunnerSettings, runner: AgentCommandRunner, env: NodeJS.ProcessEnv = process.env): AgentRunnerPort {
  return async (request) => {
    const args = ['--non-interactive', 'start', request.agentName, request.taskInstruction, '-w', request.workspacePath];
    const childEnv = { ...baseEnv(env), ...(settings.hubEndpoint ? { SCION_HUB_ENDPOINT: settings.hubEndpoint } : {}) };
    return runAgentCommand(runner, settings.bin ?? 'scion', args, request, { cwd: request.workspacePath, env: childEnv, timeoutMs: settings.timeoutMs }, (stdout) => ({ text: stdout, usage: unreportedUsage('scion') }));
  };
}

/**
 * Hermes Agent (this assistant's own CLI) in one-shot mode: real, apache-2.0-free, runs as a child process in the
 * worktree. `-z/--oneshot` prints only the final text with no banner/spinner; `--yolo` bypasses the dangerous-command
 * approval prompts the factory cannot answer unattended; `--in` sets the working directory without touching the
 * recorded session cwd. No `-m`/`--provider` override: Hermes' own model ids (e.g. `anthropic/claude-sonnet-4.6`) do
 * not match this factory's tier provider ids (`ollama`, `openai-compatible`, ...), so the tier is not passed on and
 * Hermes runs with whatever model its own config already names -- the same choice `scion` makes for the same reason.
 * Verified against `hermes -h` (one real run, read a file, answered correctly); a full edit run is unverified.
 */
export function hermesArgs(request: AgentRequest, usageFile: string): string[] {
  return ['-z', request.taskInstruction, '--in', request.workspacePath, '--yolo', '--usage-file', usageFile];
}

/** A run whose agent reports no usage: no price list entry matches it, so the run is marked `unknown`, never free. */
export function unreportedUsage(runner: string): AgentUsage {
  return { runner, provider: 'unreported', model: 'unknown', inputTokens: 0, outputTokens: 0, cacheTokens: 0 };
}

function readUsageFile(file: string): AgentUsage | undefined {
  if (!fs.existsSync(file)) return undefined;
  const parsed = parseHermesUsage(fs.readFileSync(file, 'utf8'));
  if (parsed === undefined) return undefined;
  const { provider, ...counts } = parsed;
  return { runner: 'hermes', provider: provider ?? 'unknown', ...counts };
}

/** The usage report goes to its own temp folder, never the worktree, so it can never land in the change under review. */
export function createHermesRunner(settings: AgentRunnerSettings, runner: AgentCommandRunner, env: NodeJS.ProcessEnv = process.env): AgentRunnerPort {
  return async (request) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'factory-hermes-usage-'));
    const usageFile = path.join(folder, 'usage.json');
    try {
      return await runAgentCommand(runner, settings.bin ?? 'hermes', hermesArgs(request, usageFile), request, { cwd: request.workspacePath, env: baseEnv(env), timeoutMs: settings.timeoutMs }, (stdout) => ({ text: stdout, usage: readUsageFile(usageFile) ?? unreportedUsage('hermes') }));
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  };
}

/**
 * Offline scripted runner for demos and tests. It reads <scriptDir>/<attempt>/ and copies every file into the
 * worktree, so a sample can show "first try fails, repair passes" with no model. It calls no tools, so
 * `allowedTools` has nothing to switch; the persona guard's changed-file check still applies. It has no output
 * stream, so it never calls `onOutput`; the copy is quick enough that an idle limit does not matter.
 */
export function createScriptedRunner(scriptDir: string): AgentRunnerPort {
  let attempt = 0;
  return async (request) => {
    attempt += 1;
    const source = path.join(scriptDir, String(attempt));
    if (!fs.existsSync(source)) return AGENT_RUN_OK;
    fs.cpSync(source, request.workspacePath, { recursive: true });
    return AGENT_RUN_OK;
  };
}
