/**
 * Golden-ticket replay: runs each examples/golden/*.json ticket through the real ticket-to-pr workflow, offline,
 * and compares what happened with what the file expects. Keyword decisions, the fake model, the scripted runner,
 * a throwaway git repo per ticket and VCS_PROVIDER=none, so no network and no paid service is touched.
 * Exits 1 when any outcome differs. Usage: npx tsx scripts/replay-golden.ts [<dir>]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { loadConfig } from '../src/config/env';
import { wire } from '../src/gateway/index';
import { processTicket, type PipelineDeps } from '../src/gateway/pipeline';
import { createLogger } from '../src/logging/logger';

const files = z.record(z.string().regex(/^[A-Za-z0-9._-]+$/, 'must be a plain file name'), z.string());

const goldenSchema = z.object({
  ticket: z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/), title: z.string(), description: z.string(), acceptanceCriteria: z.string() }),
  repo: files,
  verify: z.string().min(1),
  /** Files the scripted agent writes on its 1st, 2nd, 3rd run. */
  agentAttempts: z.array(files),
  expected: z.object({
    triage: z.object({ needsCode: z.boolean(), routing: z.enum(['low', 'high', 'skip']) }),
    status: z.enum(['ignored', 'pr_created', 'branch_pushed', 'quarantined', 'no_changes', 'blocked']),
    attempts: z.number().int().min(1).max(3).optional(),
    /** One entry per failed verification, in order. */
    repairTiers: z.array(z.enum(['low_fix', 'high_fix', 'unfixable'])),
    /** One entry per review-gate call: approved or not. */
    reviews: z.array(z.boolean()),
    lessonsDistilled: z.number().int().min(0),
  }),
});

type Golden = z.infer<typeof goldenSchema>;
type Observed = Golden['expected'];

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Golden', '-c', 'user.email=golden@users.noreply.local', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function writeFiles(dir: string, contents: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(contents)) fs.writeFileSync(path.join(dir, name), body);
}

/** origin.git is a local bare repo standing in for a remote; work/ is the clone the gateway owns. */
function prepareRepo(root: string, contents: Record<string, string>): string {
  const originPath = path.join(root, 'origin.git');
  const seedPath = path.join(root, 'seed');
  const repoPath = path.join(root, 'work');
  execFileSync('git', ['init', '--bare', '-b', 'main', originPath], { stdio: 'ignore' });
  writeFiles(seedPath, contents);
  git(seedPath, 'init', '-b', 'main');
  git(seedPath, 'add', '-A');
  git(seedPath, 'commit', '-m', 'seed');
  git(seedPath, 'remote', 'add', 'origin', originPath);
  git(seedPath, 'push', 'origin', 'main');
  git(root, 'clone', originPath, repoPath);
  return repoPath;
}

function prepareScript(root: string, attempts: Golden['agentAttempts']): string {
  const scriptDir = path.join(root, 'agent-script');
  fs.mkdirSync(scriptDir, { recursive: true });
  attempts.forEach((contents, index) => writeFiles(path.join(scriptDir, String(index + 1)), contents));
  return scriptDir;
}

/** Wraps the decision points so the replay sees each verdict without changing it. */
function observe(deps: PipelineDeps, observed: Observed): PipelineDeps {
  return {
    ...deps,
    triage: async (item) => {
      const result = await deps.triage(item);
      observed.triage = { needsCode: result.needsCode, routing: result.routing };
      return result;
    },
    classifyFailure: async (log) => {
      const tier = await deps.classifyFailure(log);
      observed.repairTiers.push(tier);
      return tier;
    },
    review: async (diff, criteria) => {
      const result = await deps.review(diff, criteria);
      observed.reviews.push(result.approved);
      return result;
    },
    distil: async (input) => {
      observed.lessonsDistilled += 1;
      return deps.distil(input);
    },
  };
}

async function replay(golden: Golden): Promise<Observed> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), `golden-${golden.ticket.id.toLowerCase()}-`));
  try {
    const config = loadConfig({
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      WEBHOOK_SECRET: 'golden-replay-not-a-secret',
      LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
      DECISION_PROVIDER: 'keyword',
      MODEL_LOW_PROVIDER: 'fake',
      MODEL_HIGH_PROVIDER: 'fake',
      AGENT_RUNNER: 'scripted',
      AGENT_RUNNER_SCRIPT_DIR: prepareScript(root, golden.agentAttempts),
      SQLITE_DB_PATH: path.join(root, 'memory.db'),
      REPO_PATH: prepareRepo(root, golden.repo),
      VERIFY_COMMANDS: golden.verify,
      BASELINE_CHECK: 'false',
      VCS_PROVIDER: 'none',
    });
    const { memory, pipelineDeps } = wire(config, createLogger(config.LOG_LEVEL));
    const observed: Observed = { triage: { needsCode: false, routing: 'skip' }, status: 'ignored', repairTiers: [], reviews: [], lessonsDistilled: 0 };
    try {
      const outcome = await processTicket(golden.ticket, observe(pipelineDeps, observed));
      observed.status = outcome.status;
      if ('attempts' in outcome) observed.attempts = outcome.attempts;
    } finally {
      memory.close();
    }
    return observed;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Field-by-field, so a failure names exactly what changed. */
function differences(expected: Observed, observed: Observed): string[] {
  const keys = ['triage', 'status', 'attempts', 'repairTiers', 'reviews', 'lessonsDistilled'] as const;
  return keys.flatMap((key) => {
    const want = JSON.stringify(expected[key]);
    const got = JSON.stringify(observed[key]);
    return want === got ? [] : [`${key}: expected ${want ?? 'unset'}, got ${got ?? 'unset'}`];
  });
}

async function main(): Promise<void> {
  const dir = path.resolve(process.argv[2] ?? path.join(__dirname, '..', 'examples', 'golden'));
  const names = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  if (names.length === 0) {
    console.error(`no golden tickets in ${dir}`);
    process.exitCode = 1;
    return;
  }
  let failed = 0;
  for (const name of names) {
    const parsed = goldenSchema.safeParse(JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')));
    if (!parsed.success) {
      failed += 1;
      console.log(`FAIL  ${name}  invalid file: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
      continue;
    }
    const diff = differences(parsed.data.expected, await replay(parsed.data));
    if (diff.length > 0) failed += 1;
    console.log(`${diff.length === 0 ? 'ok  ' : 'FAIL'}  ${name}${diff.length === 0 ? '' : `\n      ${diff.join('\n      ')}`}`);
  }
  console.log(`\n${names.length - failed}/${names.length} golden tickets match`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
