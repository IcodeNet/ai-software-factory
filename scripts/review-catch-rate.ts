/**
 * Review catch-rate: plants known defects in small sealed repos and measures how many the configured review gate
 * catches, and how often it rejects a clean change. Each case gets a fresh repo with one commit of the "before"
 * files and the "after" files staged, so the reviewer sees only the diff and the criteria: no history, no other
 * case, no case file. Usage: npm run review:catch-rate [-- <cases dir>] [--min-catch-rate <percent>]
 * Uses the settings in the shell and .env like the gateway; with the defaults the keyword gate runs.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config/env';
import { wire } from '../src/gateway/index';
import { loadEnvFiles } from '../src/lib/load-env';
import { createLogger } from '../src/logging/logger';
import { catchRate, reviewCaseSchema, scoreCase, type CaseScore, type ReviewCase } from '../src/review-eval/score';

function argValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
}

/** One commit of "before", then "after" written over it and staged: the diff the reviewer gets, and nothing else. */
function sealedRepo(root: string, reviewCase: ReviewCase): string {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Eval', '-c', 'user.email=eval@example.test', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q', '-b', 'main');
  writeFiles(repo, reviewCase.before);
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', 'base');
  for (const name of Object.keys(reviewCase.before)) if (!(name in reviewCase.after)) fs.rmSync(path.join(repo, name));
  writeFiles(repo, reviewCase.after);
  git('add', '-A');
  return repo;
}

function loadCases(dir: string): ReviewCase[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => reviewCaseSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'))));
}

async function main(): Promise<void> {
  const positional = process.argv.slice(2).find((arg, index, all) => !arg.startsWith('--') && all[index - 1] !== '--min-catch-rate');
  const dir = path.resolve(positional ?? 'examples/review-eval');
  const minCatch = argValue('--min-catch-rate');
  const cases = loadCases(dir);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-eval-'));
  loadEnvFiles();
  const config = loadConfig({ ...process.env, WEBHOOK_SECRET: process.env.WEBHOOK_SECRET ?? randomBytes(32).toString('hex'), SQLITE_DB_PATH: path.join(root, 'eval.db'), REPO_PATH: root });
  const { pipelineDeps } = wire(config, createLogger('silent'));
  const scores: CaseScore[] = [];
  try {
    for (const reviewCase of cases) {
      const caseRoot = fs.mkdtempSync(path.join(root, `${reviewCase.id}-`));
      const repo = sealedRepo(caseRoot, reviewCase);
      const diff = execFileSync('git', ['diff', '--cached'], { cwd: repo, encoding: 'utf8' });
      const verdict = await pipelineDeps.review(diff, reviewCase.acceptanceCriteria, { workspacePath: repo, agentName: `review-eval-${reviewCase.id}` });
      const score = scoreCase(reviewCase, { approved: verdict.approved, findings: verdict.findings ?? [] });
      scores.push(score);
      console.log(`${score.padEnd(16)} ${reviewCase.id}${reviewCase.planted === undefined ? ' (clean)' : ` (${reviewCase.planted.class})`}`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
  const rate = catchRate(scores);
  console.log(`review gate: ${config.REVIEWER_ADAPTER}`);
  console.log(`caught ${rate.caught} of ${rate.planted} planted defects (${rate.catchPercent}%); rejected ${rate.falseAlarms} of ${rate.clean} clean changes (${rate.falseAlarmPercent}%)`);
  console.log(JSON.stringify(rate));
  if (minCatch !== undefined && rate.catchPercent < Number(minCatch)) {
    console.error(`catch rate ${rate.catchPercent}% is below --min-catch-rate ${minCatch}`);
    process.exitCode = 1;
  }
}

void main();
