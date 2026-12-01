/**
 * Runs the `defect-responder` workflow once, offline: a temp repo with a CODEOWNERS file and a docs folder, the
 * real FTS5 retriever and SQLite gate store, a scripted model, in-memory notify and ticket fakes, and a stand-in
 * fix runner. The first model reply has an uncited claim on purpose, so the trail shows a rejected diagnosis,
 * a retry, a cited suggestion, a pause at the gate, a named approval, the resume and the fix attempt.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GATE_APPROVER_ROLE } from '../src/gate/types';
import { resumeFromGate } from '../src/gate/resume';
import { SqliteGateStore } from '../src/gate/sqlite-gate-store';
import { runCommand } from '../src/lib/run-command';
import { createLogger } from '../src/logging/logger';
import { SQLiteMemoryStore } from '../src/memory/sqlite-store';
import { buildOwnerChain } from '../src/owner/resolvers';
import type { WorkEvent } from '../src/ports/work-event';
import { Fts5Retriever } from '../src/retrieval/fts5-retriever';
import { defectResponderFactory, runDefectResponder, type DefectFix, type DefectResponderDeps } from '../src/workflows/defect-responder';
import { InMemoryNotify, InMemoryTicket, ScriptedModel } from '../src/workflows/defect-responder-fakes';

const RUNBOOK = `# Price cache

Prices are cached per product.
When a customer switches region, the cache key must include the region.
If the key misses the region, customers see prices from the last region served.

## Fix
Add the region to the cache key in src/cache/key.ts.
`;

const UNCITED = JSON.stringify({ summary: 'Probably the database.', claims: [{ text: 'The database returns old rows', citations: [], hypothesis: false }], proposal: 'Restart it', files: [], confidence: 0.3 });
const CITED = JSON.stringify({
  summary: 'The price cache key ignores the region.',
  claims: [
    { text: 'The runbook says a key without the region serves the last region prices', citations: [1] },
    { text: 'A past lesson saw the same miss', citations: [2] },
    { text: 'The last deploy changed the key format', citations: [], hypothesis: true },
  ],
  proposal: 'Add the region to the cache key in src/cache/key.ts and add a test for two regions.',
  files: ['src/cache/key.ts'],
  confidence: 0.86,
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=Sample Author', '-c', 'user.email=sample@users.noreply.local', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function prepareRepo(root: string): string {
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(repo, 'src/cache'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.github'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.github/CODEOWNERS'), '* @example-org/platform\n/src/cache/ @example-org/pricing\n');
  fs.writeFileSync(path.join(repo, 'src/cache/key.ts'), 'export const cacheKey = (product: string) => product;\n');
  git(repo, 'init', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'seed');
  return repo;
}

function prepareDocs(root: string): string {
  const docs = path.join(root, 'docs');
  fs.mkdirSync(path.join(docs, 'runbooks'), { recursive: true });
  fs.writeFileSync(path.join(docs, 'runbooks/price-cache.md'), RUNBOOK);
  return docs;
}

const EVENT: WorkEvent = {
  id: 'DEF-42',
  kind: 'defect',
  source: 'generic-json',
  receivedAt: new Date().toISOString(),
  title: 'Stale prices after region switch',
  body: 'After switching region the cache shows prices from the previous region. Reporter: sam@example.test',
  severity: 'high',
  service: 'pricing',
  links: [],
  fingerprint: 'generic-json:DEF-42',
  correlationId: 'DEF-42',
  hops: 0,
  revision: 0,
  raw: { reporterEmail: 'sam@example.test' },
};

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-defect-'));
  const repo = prepareRepo(root);
  const dbPath = path.join(root, 'factory.db');
  const logger = createLogger(process.env.LOG_LEVEL ?? 'warn');

  const memory = new SQLiteMemoryStore(dbPath);
  memory.recordEpisode({ id: 'ep-7', category: 'defect', triggerSignature: 'cache key region', contextSummary: 'pricing', failureReason: 'region missing from the price cache key', remedy: 'include the region in the cache key' });
  memory.close();

  const retriever = new Fts5Retriever(dbPath);
  const indexed = retriever.indexDirectory(prepareDocs(root));
  const gates = new SqliteGateStore(dbPath);
  const notify = new InMemoryNotify();
  const ticket = new InMemoryTicket();
  const model = new ScriptedModel([UNCITED, CITED]);
  const fixCalls: string[] = [];
  const fix: DefectFix = {
    run: async (item) => {
      fixCalls.push(`${item.id}: ${item.title}`);
      return { status: 'branch_pushed', ticketId: item.id, attempts: 1, branch: `ai-factory/${item.id.toLowerCase()}` };
    },
  };
  const deps: DefectResponderDeps = {
    logger,
    model,
    retriever,
    owners: buildOwnerChain({ ids: ['codeowners', 'git-blame'], repoPath: repo, runner: runCommand }),
    notify,
    ticket,
    ticketRefFor: (event) => event.id,
    gates,
    gateExpiryHours: 72,
    fix,
    fixConfidence: 0.8,
    gateUrlFor: (gateId) => `http://localhost:3000/gates/${encodeURIComponent(gateId)}`,
  };

  const first = await runDefectResponder(EVENT, deps, { logger });
  console.log('indexed docs:', JSON.stringify(indexed));
  console.log('run 1:', first.status, (first.steps ?? []).map((step) => `${step.stepId}#${step.attempts}:${step.status}`).join(' '));
  console.log('model calls:', model.prompts.length, '(first reply rejected: uncited claim)');
  console.log('ticket comment:\n' + (ticket.comments[0]?.body ?? '(none)'));
  console.log('notifications:', notify.sent.map((sent) => `${sent.level}: ${sent.subject}${sent.actionUrl ? ` -> ${sent.actionUrl}` : ''}`));
  if (first.status !== 'paused') throw new Error(`expected a paused run, got ${first.status}`);

  const approver = { id: 'river.lead', displayName: 'River Lead', roles: [GATE_APPROVER_ROLE] };
  await gates.decide(first.gateId, approver, { kind: 'approve', itemId: 'proposal', reason: 'cited runbook matches' });
  await gates.confirm(first.gateId, approver);
  const resumed = await resumeFromGate(first.gateId, { store: gates, runtimeFor: defectResponderFactory(deps), options: { logger } });
  console.log('resume:', resumed.status, resumed.status === 'resumed' ? `${resumed.fromStep} -> ${resumed.result.status}` : '');
  console.log('fix runs:', fixCalls);
  console.log('audit:', (await gates.audit(first.gateId)).map((entry) => `${entry.who} ${entry.decision} ${entry.itemId}`));
  console.log('raw payload reached the model:', model.prompts.some((prompt) => prompt.includes('reporterEmail')));
  console.log('email reached the model:', model.prompts.some((prompt) => prompt.includes('sam@example.test')));
  console.log('temp folder:', root);
  retriever.close();
  gates.close();
  if (resumed.status !== 'resumed' || fixCalls.length !== 1) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
