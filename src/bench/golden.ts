import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { FACTORY_CHECKOUT_PATH, loadConfig } from '../config/env';
import { wire } from '../gateway/index';
import { processTicket, type PipelineDeps } from '../gateway/pipeline';
import { runCommand, runOrThrow } from '../lib/run-command';
import { createLogger } from '../logging/logger';
import type { EventSink, RunEventInput } from '../ports/run-event';
import { type RunScore, runScoresSchema } from '../scorers/scorers';
import { scoringFor } from '../scorers/sink';

export const GOLDEN_DIR = path.join(FACTORY_CHECKOUT_PATH, 'examples', 'golden');

const files = z.record(z.string().regex(/^[A-Za-z0-9._-]+$/, 'must be a plain file name'), z.string());

export const goldenSchema = z.object({
  ticket: z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/), title: z.string(), description: z.string(), acceptanceCriteria: z.string() }),
  repo: files,
  verify: z.string().min(1),
  /** Files the scripted agent writes on its 1st, 2nd, 3rd run. */
  agentAttempts: z.array(files),
  expected: z.object({
    triage: z.object({ needsCode: z.boolean(), routing: z.enum(['low', 'high', 'skip']) }),
    status: z.enum(['ignored', 'pr_created', 'branch_pushed', 'quarantined', 'no_changes', 'blocked', 'awaiting_review']),
    attempts: z.number().int().min(1).max(3).optional(),
    /** One entry per failed verification, in order. */
    repairTiers: z.array(z.enum(['low_fix', 'high_fix', 'unfixable'])),
    /** One entry per review-gate call: approved or not. */
    reviews: z.array(z.boolean()),
    lessonsDistilled: z.number().int().min(0),
  }),
});

export type Golden = z.infer<typeof goldenSchema>;
export type Observed = Golden['expected'];

export interface ReplayResult {
  observed: Observed;
  /** Workflow steps started, over every run of the ticket. */
  steps: number;
  /** Times a run waited at a human gate. */
  gateWaits: number;
  /** Summed over runs; null when no run reported a cost. */
  cost: { amount: number; currency: string } | null;
  /** Run-level scorer grades (ADR 0138), every run of the ticket; empty when no scorer is enabled. */
  scores: RunScore[];
}

/**
 * Settings the replay owns: every key that picks a model, decision service, agent, code host, tracker, notifier or
 * queue, or that points at the repo, so a definition or overlay cannot take the run online or off the throwaway repo.
 */
export const PINNED_KEYS = [
  'WEBHOOK_SECRET',
  'DECISION_PROVIDER',
  'DECISION_CHAIN',
  'DECISION_URL',
  'DECISION_API_KEY',
  'DECISION_MODEL',
  'DECISION_AUTH',
  'DECISION_PRESET',
  'MODEL_CHAIN_LOW',
  'MODEL_CHAIN_HIGH',
  'MODEL_LOW_API_KEY',
  'MODEL_HIGH_API_KEY',
  'AGENT_RUNNER_BIN',
  'AGENT_HUB_URL',
  'SCALE_QUEUE_ACCOUNT',
  'SCALE_QUEUE_NAME',
  'REPO_URL',
  'BASE_BRANCH',
  'VCS_TOKEN',
  'VCS_ORG_URL',
  'VCS_PROJECT',
  'VCS_REPOSITORY',
  'TICKET_ADAPTER',
  'TICKET_URL',
  'TICKET_TOKEN',
  'TICKET_USER',
  'TICKET_WRITE_BACK',
  'NOTIFY_ADAPTER',
  'OWNER_RESOLVERS',
  'SOURCE_SECRETS',
  'MODEL_LOW_PROVIDER',
  'MODEL_LOW_MODEL',
  'MODEL_LOW_URL',
  'MODEL_HIGH_PROVIDER',
  'MODEL_HIGH_MODEL',
  'MODEL_HIGH_URL',
  'AGENT_RUNNER',
  'AGENT_RUNNER_IMPLEMENT',
  'AGENT_RUNNER_REPAIR',
  'AGENT_RUNNER_REVIEW',
  'AGENT_RUNNER_SCRIPT_DIR',
  'SQLITE_DB_PATH',
  'REPO_PATH',
  'VERIFY_COMMANDS',
  'PREPARE_COMMANDS',
  'DELIVERY_CHECK_COMMANDS',
  'BASELINE_CHECK',
  'VCS_PROVIDER',
  'SOURCE_ADAPTERS',
  'SCAN_ENABLED',
  'SELF_IMPROVE_MODE',
  'INDEPENDENT_TESTS',
] as const;

const PINNED = new Set<string>(PINNED_KEYS);

/** Drops the pinned keys; a pinned key the replay does not set (such as AGENT_RUNNER_IMPLEMENT) keeps its code default. */
export function unpinned(settings: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => !PINNED.has(key)));
}

export interface LoadedGolden {
  name: string;
  golden: Golden;
}

export type GoldenFile = LoadedGolden | { name: string; problems: string[] };

/** The system error code (EACCES, ENOENT), which names the cause without quoting any file content. */
export function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown error';
}

/** Every *.json in the folder, sorted by name; a file that fails the schema comes back with its problems. */
export function readGoldenDir(dir: string): GoldenFile[] {
  const names = fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort();
  return names.map((name) => {
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch (error) {
      return { name, problems: [`(root): cannot be read (${errorCode(error)})`] };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { name, problems: ['(root): not valid JSON'] };
    }
    const parsed = goldenSchema.safeParse(json);
    return parsed.success ? { name, golden: parsed.data } : { name, problems: parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`) };
  });
}

function git(cwd: string, ...args: string[]) {
  return runOrThrow(runCommand, 'git', ['-c', 'user.name=Golden', '-c', 'user.email=golden@users.noreply.local', ...args], { cwd });
}

function writeFiles(dir: string, contents: Record<string, string>): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(contents)) fs.writeFileSync(path.join(dir, name), body);
}

/** origin.git is a local bare repo standing in for a remote; work/ is the clone the gateway owns. */
async function prepareRepo(root: string, contents: Record<string, string>): Promise<string> {
  const originPath = path.join(root, 'origin.git');
  const seedPath = path.join(root, 'seed');
  const repoPath = path.join(root, 'work');
  await git(root, 'init', '--bare', '-b', 'main', originPath);
  writeFiles(seedPath, contents);
  await git(seedPath, 'init', '-b', 'main');
  await git(seedPath, 'add', '-A');
  await git(seedPath, 'commit', '-m', 'seed');
  await git(seedPath, 'remote', 'add', 'origin', originPath);
  await git(seedPath, 'push', 'origin', 'main');
  await git(root, 'clone', originPath, repoPath);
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
    review: async (...args) => {
      const result = await deps.review(...args);
      observed.reviews.push(result.approved);
      return result;
    },
    distil: async (input) => {
      observed.lessonsDistilled += 1;
      return deps.distil(input);
    },
  };
}

/** The benchmark grades every run when SCORERS_SAMPLE_RATE is above 0, so its figures stay the same from run to run. */
const GRADE_EVERY_RUN = () => 0;

const costSchema = z.object({ amount: z.number(), currency: z.string(), status: z.string() });

/** Counts steps and gate waits, and adds up the cost the cost sink puts on each finished run. */
function countingSink(result: ReplayResult): EventSink {
  return {
    emit(event: RunEventInput) {
      if (event.type === 'step.started') result.steps += 1;
      if (event.type === 'gate.waiting') result.gateWaits += 1;
      const scores = runScoresSchema.safeParse(event.payload?.scores);
      if (event.type === 'run.finished' && scores.success) result.scores.push(...scores.data);
      const cost = costSchema.safeParse(event.payload?.cost);
      if (event.type !== 'run.finished' || !cost.success || cost.data.status === 'off') return;
      result.cost = { amount: (result.cost?.amount ?? 0) + cost.data.amount, currency: cost.data.currency };
    },
  };
}

/** The settings the replay runs with: `settings` (from a definition or an overlay) sit under the pinned keys, so the run stays offline whatever they say. */
function offlineConfig(settings: Record<string, string>, root: string, scriptDir: string, repoPath: string, verify: string) {
  return loadConfig({
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LOG_LEVEL: process.env.LOG_LEVEL ?? 'silent',
    ...unpinned(settings),
    WEBHOOK_SECRET: 'fake-golden-replay-not-a-secret',
    DECISION_PROVIDER: 'keyword',
    MODEL_LOW_PROVIDER: 'fake',
    MODEL_HIGH_PROVIDER: 'fake',
    AGENT_RUNNER: 'scripted',
    AGENT_RUNNER_SCRIPT_DIR: scriptDir,
    SQLITE_DB_PATH: path.join(root, 'memory.db'),
    REPO_PATH: repoPath,
    VERIFY_COMMANDS: verify,
    BASELINE_CHECK: 'false',
    VCS_PROVIDER: 'none',
  });
}

const tempRoot = (name: string) => fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), `golden-${name}-`));

/**
 * Reads the settings and wires the factory once with them, without running a ticket, so a bad value (a missing price
 * list, a personas folder that is not there) is found before any setup runs. Returns the reason, or undefined when fine.
 */
export function checkSetup(settings: Record<string, string>): string | undefined {
  const root = tempRoot('check');
  try {
    const config = offlineConfig(settings, root, root, root, 'true');
    const { memory, cost } = wire(config, createLogger(config.LOG_LEVEL));
    memory.close();
    cost.close();
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : 'unknown error';
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Runs one golden ticket through the real ticket-to-pr workflow in a throwaway repo. */
export async function replayGolden(golden: Golden, settings: Record<string, string> = {}): Promise<ReplayResult> {
  const root = tempRoot(golden.ticket.id.toLowerCase());
  try {
    const config = offlineConfig(settings, root, prepareScript(root, golden.agentAttempts), await prepareRepo(root, golden.repo), golden.verify);
    const { memory, pipelineDeps, cost } = wire(config, createLogger(config.LOG_LEVEL));
    const result: ReplayResult = { observed: { triage: { needsCode: false, routing: 'skip' }, status: 'ignored', repairTiers: [], reviews: [], lessonsDistilled: 0 }, steps: 0, gateWaits: 0, cost: null, scores: [] };
    try {
      const outcome = await processTicket(golden.ticket, { ...observe(pipelineDeps, result.observed), events: cost.wrapSink(scoringFor(config, GRADE_EVERY_RUN)(countingSink(result))) });
      result.observed.status = outcome.status;
      if ('attempts' in outcome) result.observed.attempts = outcome.attempts;
    } finally {
      memory.close();
      cost.close();
    }
    return result;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** Field-by-field, so a failure names exactly what changed. */
export function differences(expected: Observed, observed: Observed): string[] {
  const keys = ['triage', 'status', 'attempts', 'repairTiers', 'reviews', 'lessonsDistilled'] as const;
  return keys.flatMap((key) => {
    const want = JSON.stringify(expected[key]);
    const got = JSON.stringify(observed[key]);
    return want === got ? [] : [`${key}: expected ${want ?? 'unset'}, got ${got ?? 'unset'}`];
  });
}
