/**
 * Pushes one sample work item through the whole pipeline with no network and no paid service:
 * keyword decisions, the fake model, the scripted runner, and a throwaway git repo with VCS_PROVIDER=none.
 * The first agent attempt is wrong on purpose, so the run shows verify -> heal -> review -> lesson -> branch.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/env';
import { wire } from '../src/gateway/index';
import { processTicket } from '../src/gateway/pipeline';
import type { WorkItem } from '../src/ports/work-item';
import { createLogger } from '../src/logging/logger';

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

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-sample-'));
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
  const { memory, pipelineDeps } = wire(config, createLogger(config.LOG_LEVEL));
  const item: WorkItem = {
    id: 'SAMPLE-1',
    title: 'Add a greet function',
    description: 'greet(name) should return a friendly greeting.',
    acceptanceCriteria: "greet('Ada') returns 'Hello, Ada!' and check.js passes",
  };

  const outcome = await processTicket(item, pipelineDeps);
  const lessons = memory.retrieveRelevantMemories('greet test expected behaviour', 2);
  memory.close();

  console.log('outcome:', JSON.stringify(outcome));
  console.log('lessons stored:', lessons.map((lesson) => lesson.remedy));
  console.log('branches on origin:', git(originPath, 'branch', '--list').trim().split('\n').map((line) => line.trim()));
  console.log('commit on work branch:', git(originPath, 'log', '-1', '--format=%s', 'ai-factory/sample-1').trim());
  console.log('temp folder:', root);
  if (outcome.status !== 'branch_pushed') process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
