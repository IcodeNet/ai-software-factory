/**
 * Runs the `risk-capture` workflow once, offline: the real `file` source over a temp copy of the sample drop
 * folder, the real SQLite gate and risk stores, a fake model that scores by keyword, an in-memory ticket adapter
 * and scripted approvals. It prints each stage: scan, gate 1, scores, drafts, gate 2, the confirmation, the
 * created tickets and both audit trails.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileSource } from '../src/adapters/source/file';
import { resumeFromGate } from '../src/gate/resume';
import { SqliteGateStore } from '../src/gate/sqlite-gate-store';
import { GATE_APPROVER_ROLE } from '../src/gate/types';
import { createLogger } from '../src/logging/logger';
import type { Completion, CompletionOptions, ModelPort } from '../src/ports/model';
import { purgeExpiredSignals, RiskSignalStore } from '../src/risk/signal-store';
import { loadTaxonomy } from '../src/risk/taxonomy';
import { parseTemplate } from '../src/templates/load';
import { InMemoryTicket } from '../src/workflows/defect-responder-fakes';
import { confirmTicketCreation, pendingTicketCount, riskCaptureFactory, riskScanEvent, runRiskCapture, type CreateOutput, type DraftOutput, type RiskCaptureDeps, type ScoreOutput } from '../src/workflows/risk-capture';

const EXAMPLES = path.join(__dirname, '..', 'examples', 'risk');
const PROJECT = 'acme-widgets';

/** Scores by keyword so the run is repeatable; a signal with no keyword match comes back unclear. */
class KeywordRiskModel implements ModelPort {
  readonly id = 'fake-risk';
  readonly prompts: string[] = [];

  async complete(prompt: string, _options: CompletionOptions): Promise<Completion> {
    this.prompts.push(prompt);
    const excerpt = prompt.slice(prompt.lastIndexOf('Excerpt:'));
    const reply = /supplier|ships/i.test(excerpt)
      ? { category: 'supplier', likelihood: 'likely', impact: 'major', velocity: 'fast', confidence: 0.85, rationale: 'The supplier has named a three week slip on a part the build needs.' }
      : /one engineer|on leave/i.test(excerpt)
        ? { category: 'people', likelihood: 'possible', impact: 'moderate', velocity: 'moderate', confidence: 0.75, rationale: 'One person holds the firmware build and will be away.' }
        : { category: 'delivery', likelihood: 'possible', impact: 'minor', confidence: 0.2, rationale: 'The text names no consequence.', unclear: true };
    return { text: JSON.stringify(reply), provider: this.id, model: 'fake' };
  }
}

function printSection(title: string, lines: string[]): void {
  console.log(`\n== ${title} ==`);
  for (const line of lines) console.log(`  ${line}`);
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-risk-'));
  const dropDir = path.join(root, 'inbox');
  fs.cpSync(path.join(EXAMPLES, 'signals'), dropDir, { recursive: true });
  const dbPath = path.join(root, 'factory.db');
  const logger = createLogger(process.env.LOG_LEVEL ?? 'warn');

  const gates = new SqliteGateStore(dbPath);
  const store = new RiskSignalStore(dbPath);
  purgeExpiredSignals(store, 30, logger);
  const template = parseTemplate(fs.readFileSync(path.join(EXAMPLES, 'ticket-template.json'), 'utf8'), 'ticket-template.json');
  if (!template.ok) throw new Error(template.issues.join('; '));
  const model = new KeywordRiskModel();
  const ticket = new InMemoryTicket();
  const deps: RiskCaptureDeps = {
    logger,
    sources: [createFileSource({ dir: dropDir, projects: [PROJECT], logger })],
    projects: [PROJECT],
    store,
    gates,
    gateExpiryHours: 72,
    model,
    taxonomy: loadTaxonomy(path.join(EXAMPLES, 'taxonomy.json')),
    minScore: 1,
    ticket,
    template: template.template,
    ticketProject: 'AWD',
    ticketType: 'Risk',
  };
  const now = new Date();
  const event = riskScanEvent({ project: PROJECT, from: new Date(now.getTime() - 14 * 86_400_000).toISOString(), to: new Date(now.getTime() + 60_000).toISOString() }, now.toISOString());
  const reviewer = { id: 'casey.reviewer', displayName: 'Casey Reviewer', roles: [GATE_APPROVER_ROLE] };
  const lead = { id: 'morgan.lead', displayName: 'Morgan Lead', roles: [GATE_APPROVER_ROLE] };
  const resume = (gateId: string) => resumeFromGate(gateId, { store: gates, runtimeFor: riskCaptureFactory(deps), options: { logger } });

  const first = await runRiskCapture(event, deps, { logger });
  if (first.status !== 'paused') throw new Error(`expected a pause at signal-review, got ${first.status}`);
  const signalGate = await gates.get(first.gateId);
  printSection('scan', (signalGate?.items ?? []).map((item) => `${item.id}: ${JSON.stringify(item.payload)}`));

  await gates.decide(first.gateId, reviewer, { kind: 'approve', itemId: 'file:sig-101', reason: 'real supplier slip' });
  await gates.decide(first.gateId, reviewer, { kind: 'edit', itemId: 'file:sig-102', payload: { title: 'Firmware build depends on one engineer', excerpt: 'Only one engineer can build the widget controller firmware, and they are on leave from next month.', source: 'file' }, reason: 'clearer wording' });
  await gates.decide(first.gateId, reviewer, { kind: 'batch_reject', itemIds: ['file:sig-103'], reason: 'social chat' });
  await gates.decide(first.gateId, reviewer, { kind: 'approve', itemId: 'file:sig-104', reason: 'worth a check' });
  await gates.decide(first.gateId, reviewer, { kind: 'add', payload: { title: 'Test rig booked twice', excerpt: 'Two teams booked the only test rig for the same week.', source: 'human' }, reason: 'raised in the corridor' });
  await gates.confirm(first.gateId, reviewer);
  printSection('gate 1: signal-review decisions', (await gates.audit(first.gateId)).map((entry) => `${entry.who} ${entry.decision} ${entry.itemId}${entry.reason ? ` (${entry.reason})` : ''}`));

  const second = await resume(first.gateId);
  if (second.status !== 'resumed' || second.result.status !== 'paused') throw new Error(`expected a pause at ticket-review, got ${second.status}`);
  const score = second.result.outputs['score'] as ScoreOutput;
  printSection('scores', score.scored.map(({ signal, score: result }) => (result.status === 'scored' ? `${signal.id}: ${result.category} ${result.likelihood} x ${result.impact} = ${result.score} (${result.priority})` : `${signal.id}: unclear (${result.reasons.join('; ')})`)));
  const drafts = second.result.outputs['draft'] as DraftOutput;
  printSection('drafts', drafts.drafts.map((draft) => `draft-${draft.signalId}: ${draft.title} [${draft.labels.join(', ')}]${draft.warnings.length > 0 ? ` warnings: ${draft.warnings.join('; ')}` : ''}`));

  const ticketGateId = second.result.gateId;
  const firmwareDraft = drafts.drafts.find((draft) => draft.signalId === 'file:sig-102');
  await gates.decide(ticketGateId, lead, { kind: 'approve', itemId: 'draft-file:sig-101' });
  if (firmwareDraft) await gates.decide(ticketGateId, lead, { kind: 'edit', itemId: 'draft-file:sig-102', payload: { ...firmwareDraft, title: 'Risk: firmware build has a single owner' }, reason: 'shorter title' });
  await gates.decide(ticketGateId, lead, { kind: 'reject', itemId: 'draft-file:sig-104', reason: 'too vague to track' });
  await gates.decide(ticketGateId, lead, { kind: 'approve', itemId: 'draft-human-5' });
  printSection('gate 2: ticket-review decisions', (await gates.audit(ticketGateId)).map((entry) => `${entry.who} ${entry.decision} ${entry.itemId}${entry.reason ? ` (${entry.reason})` : ''}`));

  const pending = await pendingTicketCount(gates, ticketGateId);
  await confirmTicketCreation(gates, store, ticketGateId, lead, pending.count);
  printSection('confirmation', [`${pending.question} ${lead.id}: yes`]);

  const third = await resume(ticketGateId);
  if (third.status !== 'resumed' || third.result.status !== 'completed') throw new Error(`expected a completed run, got ${third.status}`);
  const created = third.result.outputs['create'] as CreateOutput;
  printSection('created tickets', [...created.created.map((item) => `${item.ref} from ${item.signalId}: ${ticket.created.find((draft) => draft.body.includes(item.signalId))?.title ?? ''}`), ...created.failed.map((item) => `FAILED ${item.signalId}: ${item.reason}`)]);

  printSection('audit trail: gate decisions', (await gates.auditLog()).map((entry) => `${entry.when} ${entry.who} ${entry.decision} ${entry.gateId.split(':').at(-1)}/${entry.itemId}`));
  printSection('audit trail: risk workflow', store.audit().map((entry) => `${entry.when} ${entry.who} ${entry.action} ${entry.subject}: ${entry.detail}`));
  printSection('privacy', [
    `email reached the model: ${model.prompts.some((prompt) => prompt.includes('@supplier.example.test'))}`,
    `phone reached the model: ${model.prompts.some((prompt) => prompt.includes('7946 0958'))}`,
    `stored signals: ${store.count()}`,
    `temp folder: ${root}`,
  ]);
  store.close();
  gates.close();
  if (created.created.length !== pending.count) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
