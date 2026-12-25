/**
 * Runs the `ticket-to-pr` workflow once, offline, through the workflow engine: keyword decisions, the fake model,
 * the scripted runner, a throwaway git repo and VCS_PROVIDER=none. The shipped personas are loaded and checked,
 * and two pipeline hooks run: one that annotates and one fail-closed path guard. The first agent attempt is wrong
 * on purpose, so the run shows verify -> heal -> review -> lesson -> branch.
 *
 * `--plan` runs the plan gate instead (ADR 0130): plan -> gate -> approve -> implement -> branch. `--plan --reject`
 * first rejects the plan with a reason, so the planner runs a second round before the approve. The scripted runner
 * cannot be held to a tool list, so a stand-in planner answers the plan step with a fixed plan; everything else is real.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/env';
import { wire } from '../src/gateway/index';
import type { WorkItem } from '../src/ports/work-item';
import { createProtectedPathsHook } from '../src/hooks/protected-paths';
import { HookRunner } from '../src/hooks/runner';
import { createLogger } from '../src/logging/logger';
import { defaultPersonasDir, loadPersonas } from '../src/personas/loader';
import type { Hook } from '../src/ports/hook';
import { runWorkflow } from '../src/workflows/engine';
import { createTicketToPrRuntime, toTicketOutcome, workEventFromItem, type PipelineDeps } from '../src/workflows/ticket-to-pr';
import { SqliteGateStore } from '../src/gate/sqlite-gate-store';
import { walkPlanGate } from '../src/workflows/plan-walkthrough';
import type { AgentRunnerPort } from '../src/ports/agent-runner';

const STAND_IN_PLAN = '{"steps": [{"summary": "Make greet(name) return Hello, <name>!", "files": ["greet.js"]}], "risks": ["check.js expects the exact punctuation"]}';

/** Only the plan step is answered here; every other agent run goes to the scripted runner. */
function withStandInPlanner(launchAgent: AgentRunnerPort): AgentRunnerPort {
  return async (request) => (request.role === 'plan' ? { status: 'ok', output: STAND_IN_PLAN } : launchAgent(request));
}

const CHECK_JS = `const assert = require('node:assert');
const { greet } = require('./greet');
assert.strictEqual(greet('Ada'), 'Hello, Ada!');
console.log('check passed');
`;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Sample', '-c', 'user.email=sample@users.noreply.local', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function writeFiles(dir: string, files: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
}

/** origin.git is a local bare repo standing in for a remote; work/ is the clone the gateway owns. */
function prepareRepo(root: string): { repoPath: string; originPath: string } {
  const originPath = path.join(root, 'origin.git');
  const seedPath = path.join(root, 'seed');
  const repoPath = path.join(root, 'work');
  execFileSync('git', ['init', '--bare', '-b', 'main', originPath], { stdio: 'ignore' });
  writeFiles(seedPath, { 'check.js': CHECK_JS, 'greet.js': "exports.greet = () => '';\n" });
  git(seedPath, 'init', '-b', 'main');
  git(seedPath, 'add', '-A');
  git(seedPath, 'commit', '-m', 'seed');
  git(seedPath, 'remote', 'add', 'origin', originPath);
  git(seedPath, 'push', 'origin', 'main');
  git(root, 'clone', originPath, repoPath);
  return { repoPath, originPath };
}

function prepareScript(root: string): string {
  const scriptDir = path.join(root, 'agent-script');
  writeFiles(path.join(scriptDir, '1'), { 'greet.js': 'exports.greet = (name) => `Hello ${name}`;\n' });
  writeFiles(path.join(scriptDir, '2'), { 'greet.js': 'exports.greet = (name) => `Hello, ${name}!`;\n' });
  return scriptDir;
}

const sizeNote: Hook = {
  id: 'diff-size-note',
  points: ['beforeReview'],
  failureMode: 'fail-open',
  timeoutMs: 1_000,
  run: async (context) => ({ action: 'annotate', note: `diff is ${(context.diff ?? '').split('\n').length} lines` }),
};

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-workflow-'));
  const { repoPath, originPath } = prepareRepo(root);
  const config = loadConfig({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    WEBHOOK_SECRET: 'test-sample-webhook-secret',
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
    DECISION_PROVIDER: 'keyword',
    MODEL_LOW_PROVIDER: 'fake',
    MODEL_HIGH_PROVIDER: 'fake',
    AGENT_RUNNER: 'scripted',
    AGENT_RUNNER_SCRIPT_DIR: prepareScript(root),
    SQLITE_DB_PATH: path.join(root, 'memory.db'),
    REPO_PATH: repoPath,
    VERIFY_COMMANDS: 'node check.js',
    BASELINE_CHECK: 'false',
    VCS_PROVIDER: 'none',
  });
  const logger = createLogger(config.LOG_LEVEL);
  const { memory, pipelineDeps } = wire(config, logger);
  const personas = loadPersonas({ defaultsDir: defaultPersonasDir(path.resolve(__dirname, '..')) });
  const hooks = new HookRunner([sizeNote, createProtectedPathsHook(['infra/'])], logger);
  const item: WorkItem = {
    id: 'SAMPLE-2',
    title: 'Add a greet function',
    description: 'greet(name) should return a friendly greeting.',
    acceptanceCriteria: "greet('Ada') returns 'Hello, Ada!' and check.js passes",
  };

  if (process.argv.includes('--plan')) {
    const deps: PipelineDeps = { ...pipelineDeps, hooks, personas, launchAgent: withStandInPlanner(pipelineDeps.launchAgent) };
    const gates = new SqliteGateStore(path.join(root, 'memory.db'));
    const walk = await walkPlanGate(item, { pipeline: deps, gates }, process.argv.includes('--reject'));
    gates.close();
    memory.close();
    for (const step of walk.steps) console.log('plan gate:', step);
    console.log('outcome:', JSON.stringify(walk.outcome));
    console.log('branches on origin:', git(originPath, 'branch', '--list').trim().split('\n').map((line) => line.trim()));
    console.log('temp folder:', root);
    if (walk.outcome.status !== 'branch_pushed') process.exitCode = 1;
    return;
  }
  const { runtime, triageResult } = createTicketToPrRuntime(item, { ...pipelineDeps, hooks, personas });
  const result = await runWorkflow(runtime, workEventFromItem(item), { logger, hooks, personas });
  const outcome = toTicketOutcome(item, result, triageResult()?.needsHuman ?? false);
  const lessons = memory.retrieveRelevantMemories('greet test expected behaviour', 2);
  memory.close();

  console.log('workflow:', result.workflowId, '->', result.status);
  console.log('steps:', (result.steps ?? []).map((step) => `${step.stepId}#${step.attempts}:${step.status}`).join(' '));
  console.log('personas loaded:', personas.list().map((persona) => `${persona.id}(${personas.originOf(persona.id)})`).join(', '));
  console.log('hook notes:', result.status === 'not_triggered' ? [] : result.annotations);
  console.log('outcome:', JSON.stringify(outcome));
  console.log('lessons stored:', lessons.map((lesson) => lesson.remedy));
  console.log('branches on origin:', git(originPath, 'branch', '--list').trim().split('\n').map((line) => line.trim()));
  console.log('temp folder:', root);
  if (outcome.status !== 'branch_pushed') process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
