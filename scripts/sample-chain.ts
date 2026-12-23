/**
 * Runs the pluggable edges once, offline, with invented data. A signed generic-json defect arrives, the routing
 * rules pick a workflow, that workflow files a ticket through the file adapter and hands off once to a second
 * workflow, and a repeat of the same alert is dropped by the fingerprint window. A third hand-off back to the
 * first workflow is refused as a cycle. Run events go to an in-memory recorder through the engine's `events` sink.
 */
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileNotifyAdapter } from '../src/adapters/notify/file';
import { createGenericJsonSource, GENERIC_JSON_SIGNATURE_HEADER } from '../src/adapters/source/generic-json';
import { FileTicketAdapter } from '../src/adapters/ticket/file';
import { SqliteDedupeStore } from '../src/dedupe/sqlite-dedupe';
import { createLogger } from '../src/logging/logger';
import type { EventSink, RunEventInput } from '../src/ports/run-event';
import type { InboundRequest } from '../src/ports/source';
import type { Handoff, Workflow } from '../src/ports/workflow';
import { dispatch, type HandoffShaper } from '../src/router/dispatcher';
import { parseRoutingRules } from '../src/router/rules';
import { WorkflowCatalog, type WorkflowFactory } from '../src/workflows/engine';

const SECRET = 'test-sample-chain-secret-value';

const RULES = JSON.stringify({
  version: 1,
  rules: [
    { id: 'prod-defects', description: 'Production defects at medium or above', match: { kinds: ['defect'], environment: 'production', minSeverity: 'medium' }, workflow: 'file-defect' },
    { id: 'tickets', match: { kinds: ['ticket'] }, workflow: 'notify-owner' },
    { id: 'fallback', match: {}, workflow: 'log-only', default: true },
  ],
});

const DEFECT = {
  version: 1,
  id: 'chk-2026-10-22-0007',
  kind: 'defect',
  title: 'Basket total ignores voucher SAMPLE10 after 3 items',
  body: 'Steps to reproduce:\n1. Add three items\n2. Apply SAMPLE10\n\nExpected: total drops by 10%.',
  severity: 'high',
  environment: 'production',
  service: 'basket',
  labels: ['checkout'],
};

function signedRequest(body: unknown): InboundRequest {
  const rawBody = Buffer.from(JSON.stringify(body));
  const signature = `sha256=${createHmac('sha256', SECRET).update(rawBody).digest('hex')}`;
  return { headers: { [GENERIC_JSON_SIGNATURE_HEADER]: signature }, rawBody, path: '/sources/generic-json' };
}

async function main(): Promise<void> {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'factory-chain-'));
  const logger = createLogger(process.env.LOG_LEVEL ?? 'warn');
  const tickets = new FileTicketAdapter({ dir: path.join(root, 'tickets') });
  const notices = new FileNotifyAdapter({ dir: path.join(root, 'notices') });
  const dedupe = new SqliteDedupeStore(path.join(root, 'factory.db'), { windowMinutes: 30 });
  const recorded: RunEventInput[] = [];
  const events: EventSink = { emit: (event) => recorded.push(event) };

  const fileDefect: Workflow = { id: 'file-defect', trigger: { kinds: ['defect'] }, steps: [{ id: 'file-ticket', hookPoints: [] }], handoff: { toWorkflow: 'notify-owner', emitKind: 'ticket', hopLimit: 3, when: 'on_success' } };
  const notifyOwner: Workflow = { id: 'notify-owner', trigger: { kinds: ['ticket'] }, steps: [{ id: 'notify', hookPoints: [] }], handoff: { toWorkflow: 'file-defect', emitKind: 'defect', hopLimit: 3, when: 'always' } };

  const factories: Record<string, WorkflowFactory> = {
    'file-defect': (event) => ({
      definition: fileDefect,
      steps: {
        'file-ticket': {
          id: 'file-ticket',
          run: async () => ({ status: 'done', output: await tickets.create({ project: 'shop', title: event.title, body: event.body, type: 'Bug', labels: ['from-chain'], correlationId: event.correlationId }) }),
        },
      },
      quarantine: async () => 'kept',
    }),
    'notify-owner': (event) => ({
      definition: notifyOwner,
      steps: {
        notify: { id: 'notify', run: async () => ({ status: 'done', output: await notices.send({ level: 'action_needed', channel: 'team-basket', subject: `New ticket: ${event.title}`, body: event.body, correlationId: event.correlationId }) }) },
      },
      quarantine: async () => 'kept',
    }),
  };
  const catalog = new WorkflowCatalog(factories);
  const rules = parseRoutingRules(RULES, 'sample-rules.json', catalog.names());
  const handoffs: Record<string, Handoff> = Object.fromEntries([fileDefect, notifyOwner].flatMap((workflow) => (workflow.handoff ? [[workflow.id, workflow.handoff]] : [])));
  const linkTicket: HandoffShaper = (parent, result) => {
    const ref = result.status === 'completed' ? (result.outputs['file-ticket'] as { ref: string; url: string }) : undefined;
    return ref ? { title: `${ref.ref}: ${parent.title}`, links: [{ rel: 'origin', url: ref.url }] } : {};
  };

  const source = createGenericJsonSource({ secret: SECRET });
  const [first] = await source.handleWebhook(signedRequest(DEFECT));
  const [repeat] = await source.handleWebhook(signedRequest({ ...DEFECT, id: 'chk-2026-10-22-0008', title: 'Basket total ignores voucher SAMPLE10 after 4 items' }));
  if (!first || !repeat) throw new Error('the source returned no events');

  const deps = { rules, catalog, dedupe, logger, handoffs, shapeHandoff: { 'file-defect': linkTicket }, events };
  const firstOutcome = await dispatch(first, deps);
  const repeatOutcome = await dispatch(repeat, deps);
  dedupe.close();

  console.log('fingerprints equal:', first.fingerprint === repeat.fingerprint);
  console.log('trail:');
  for (const entry of [...firstOutcome.trail, ...repeatOutcome.trail]) console.log(' ', JSON.stringify(entry));
  console.log('run events:', recorded.map((event) => `${event.workflow}:${event.type}${event.step ? `:${event.step}` : ''}`).join(' '));
  console.log('tickets written:', fs.readdirSync(path.join(root, 'tickets')).sort().join(', '));
  console.log('notices written:', fs.readdirSync(path.join(root, 'notices', 'team-basket')).length);
  console.log('temp folder:', root);

  const handoffsDone = firstOutcome.trail.filter((entry) => entry.kind === 'handoff').length;
  const dropped = repeatOutcome.trail.some((entry) => entry.kind === 'dropped_duplicate');
  const cycleRefused = firstOutcome.trail.some((entry) => entry.kind === 'handoff_refused' && entry.reason === 'cycle');
  if (handoffsDone !== 1 || !dropped || !cycleRefused) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
