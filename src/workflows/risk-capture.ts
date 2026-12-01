import { z } from 'zod';
import type { ConfirmedGateOutput, RuntimeFactory } from '../gate/resume';
import { newGateId } from '../gate/sqlite-gate-store';
import { GATE_APPROVER_ROLE, type GateStore } from '../gate/types';
import { redactWorkEvent } from '../hooks/redact';
import type { Logger } from '../logging/logger';
import { GateRefusedError, type Approver, type Gate } from '../ports/gate';
import type { ModelPort } from '../ports/model';
import type { CollectQuery, SourcePort } from '../ports/source';
import type { TicketDraft, TicketPort } from '../ports/ticket';
import type { TicketTemplate } from '../ports/ticket-template';
import type { Workflow } from '../ports/workflow';
import type { WorkEvent } from '../ports/work-event';
import { maskSignalText } from '../risk/privacy';
import { assertProjectAllowed, ProjectNotAllowedError } from '../risk/projects';
import { redactText } from '../events/redact';
import { scoreSignal, type RiskScore } from '../risk/scorer';
import type { RiskSignalStore } from '../risk/signal-store';
import type { RiskTaxonomy } from '../risk/taxonomy';
import { validate } from '../templates/validate';
import { runWorkflow, type RunOptions, type RunResult } from './engine';
import type { EngineStepResult, StepContext, WorkflowRuntime } from './types';

export const RISK_CAPTURE_ID = 'risk-capture';
export const RISK_SCAN_SOURCE = 'risk-scan';
export const SIGNAL_ITEM_TYPE = 'risk-signal';
export const DRAFT_ITEM_TYPE = 'risk-ticket-draft';

/** Kept under the gate payload's 200-item array cap, so no signal is cut from a resume point. */
export const MAX_SIGNALS_PER_SCAN = 100;

/** Two gated steps; every step reads earlier results from `previous` only, so a fresh runtime resumes after each gate. */
export const riskCaptureWorkflow: Workflow = {
  id: RISK_CAPTURE_ID,
  trigger: { kinds: ['signal'], sources: [RISK_SCAN_SOURCE] },
  steps: [
    { id: 'scan', hookPoints: [] },
    { id: 'signal-review', hookPoints: [], gate: 'signal-review' },
    { id: 'score', hookPoints: [] },
    { id: 'draft', hookPoints: [] },
    { id: 'ticket-review', hookPoints: [], gate: 'ticket-review' },
    { id: 'create', hookPoints: [] },
  ],
};

export interface RiskCaptureDeps {
  logger: Logger;
  /** Pull-mode sources; any without `collect` is skipped. */
  sources: readonly Pick<SourcePort, 'id' | 'collect'>[];
  projects: readonly string[];
  store: Pick<RiskSignalStore, 'save' | 'appendAudit'>;
  gates: Pick<GateStore, 'open'>;
  gateExpiryHours: number;
  model: Pick<ModelPort, 'complete'>;
  taxonomy: RiskTaxonomy;
  /** Scored signals below this likelihood * impact product are not drafted. */
  minScore: number;
  ticket: Pick<TicketPort, 'create'>;
  template: TicketTemplate;
  ticketProject: string;
  ticketType: string;
}

/** The trigger event names the project and window in neutral fields, because `raw` is dropped on resume. */
const scanRequestSchema = z.object({ from: z.iso.datetime({ offset: true }), to: z.iso.datetime({ offset: true }) });

export function riskScanEvent(query: CollectQuery, receivedAt: string): WorkEvent {
  const id = `scan-${query.project}-${query.from.slice(0, 10)}-${query.to.slice(0, 10)}`;
  return {
    id,
    kind: 'signal',
    source: RISK_SCAN_SOURCE,
    receivedAt,
    title: `Risk scan for ${query.project}`,
    body: JSON.stringify({ from: query.from, to: query.to }),
    service: query.project,
    links: [],
    fingerprint: `${RISK_SCAN_SOURCE}:${id}`,
    correlationId: id,
    hops: 0,
    revision: 0,
    raw: undefined,
  };
}

export const signalPayloadSchema = z.object({ title: z.string().trim().min(1).max(200), excerpt: z.string().trim().min(1).max(2_000), source: z.string().min(1).max(100).default('human') });

export type SignalPayload = z.infer<typeof signalPayloadSchema>;

export interface ScanSignal extends SignalPayload {
  id: string;
}

export interface ScanOutput {
  project: string;
  from: string;
  to: string;
  signals: ScanSignal[];
  truncated: number;
}

export interface ScoredSignal {
  signal: ScanSignal;
  score: RiskScore;
}

export interface ScoreOutput {
  scored: ScoredSignal[];
  belowThreshold: string[];
  invalid: string[];
}

export const draftPayloadSchema = z.object({
  signalId: z.string().min(1),
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().min(1).max(20_000),
  labels: z.array(z.string().min(1).max(50)).max(20),
  priority: z.string().min(1).max(50).optional(),
  warnings: z.array(z.string()).max(50).default([]),
});

export type DraftPayload = z.infer<typeof draftPayloadSchema>;

export interface DraftOutput {
  drafts: DraftPayload[];
}

export interface CreateOutput {
  created: { signalId: string; ref: string; url: string }[];
  failed: { signalId: string; reason: string }[];
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function need<T>(input: StepContext, stepId: string): T {
  if (!(stepId in input.previous)) throw new Error(`risk-capture step ${input.stepId} needs the output of ${stepId}`);
  return input.previous[stepId] as T;
}

function confirmedGate(input: StepContext, stepId: string): ConfirmedGateOutput | undefined {
  const value = input.previous[stepId];
  return typeof value === 'object' && value !== null && (value as { state?: unknown }).state === 'confirmed' ? (value as ConfirmedGateOutput) : undefined;
}

function sectionValues(signal: ScanSignal, score: RiskScore): Record<string, string> {
  const evidence = `${signal.excerpt}\n\nSource: ${signal.source}. Signal id: ${signal.id}.`;
  if (score.status === 'unclear') return { category: 'unclear', likelihood: 'unclear', impact: 'unclear', priority: 'unclear', rationale: `Scoring was unclear: ${score.reasons.join('; ')}.`, evidence };
  return { category: score.category, likelihood: score.likelihood, impact: score.impact, velocity: score.velocity ?? 'not scored', priority: score.priority, score: String(score.score), rationale: score.rationale, evidence };
}

/** Renders one marked section per template field; fields the workflow has no value for stay absent, so validation names them. */
export function draftBody(template: TicketTemplate, values: Record<string, string>): string {
  const sections = template.fields.flatMap((field) => (field.marker !== undefined && values[field.name] !== undefined ? [`## ${field.marker}\n${values[field.name]}`] : []));
  const criteria = template.acceptanceCriteria ? [`## ${template.acceptanceCriteria.marker}\n- [ ] An owner is named for this risk\n- [ ] A mitigation or acceptance decision is recorded`] : [];
  return [...sections, ...criteria].join('\n\n');
}

function draftFor(scored: ScoredSignal, deps: RiskCaptureDeps): DraftPayload {
  const { signal, score } = scored;
  const title = `Risk: ${signal.title}`.slice(0, 200);
  const body = maskSignalText(draftBody(deps.template, sectionValues(signal, score)));
  const check = validate({ title, body }, deps.template);
  const warnings = check.ok ? [] : [...check.missing.map((name) => `template field ${name} is missing`), ...check.unclear.map((name) => `template field ${name} is unclear`)];
  const labels = score.status === 'scored' ? ['risk', `risk:${score.category}`] : ['risk', 'risk:unclear'];
  return { signalId: signal.id, title, body, labels, ...(score.status === 'scored' ? { priority: score.priority } : {}), warnings };
}

function ticketDraft(payload: DraftPayload, deps: RiskCaptureDeps, correlationId: string): TicketDraft {
  return { project: deps.ticketProject, title: payload.title, body: payload.body, type: deps.ticketType, labels: payload.labels, ...(payload.priority ? { priority: payload.priority } : {}), correlationId };
}

/** Builds the runtime for one scan event. A fresh runtime per run, as the catalogue and resume expect. */
export function createRiskCaptureRuntime(event: WorkEvent, deps: RiskCaptureDeps): WorkflowRuntime<{ stepId: string; cause: string }> {
  const redacted = redactWorkEvent(event);
  const log = deps.logger.child({ workflowId: RISK_CAPTURE_ID, eventId: event.id, correlationId: event.correlationId });
  const audit = (action: Parameters<RiskCaptureDeps['store']['appendAudit']>[0]['action'], subject: string, detail: string): void => deps.store.appendAudit({ who: 'system', correlationId: event.correlationId, action, subject, detail });
  const policy = { requiredApproverRole: GATE_APPROVER_ROLE, expiresAfterHours: deps.gateExpiryHours, requireSecondPerson: false };

  const scan = async (input: StepContext): Promise<EngineStepResult> => {
    const project = event.service ?? '';
    const window = scanRequestSchema.safeParse(parseJson(event.body));
    if (!window.success) return { status: 'failed', reason: 'scan event body must be {"from","to"} ISO-8601 times', retryable: false };
    try {
      assertProjectAllowed(project, deps.projects);
    } catch (error) {
      if (error instanceof ProjectNotAllowedError) return { status: 'blocked', reason: error.message };
      throw error;
    }
    const query: CollectQuery = { project, from: window.data.from, to: window.data.to };
    const collected = [];
    for (const source of deps.sources) {
      if (!source.collect) continue;
      const events = await source.collect(query, input.signal);
      collected.push(...events.filter((item) => item.kind === 'signal'));
    }
    const kept = collected.slice(0, MAX_SIGNALS_PER_SCAN);
    const signals: ScanSignal[] = kept.map((item) => ({ id: item.id, title: maskSignalText(item.title).slice(0, 200), excerpt: maskSignalText(item.body || item.title), source: item.source }));
    deps.store.save(signals.map((signal) => ({ id: signal.id, project, correlationId: event.correlationId, source: signal.source, title: signal.title, excerpt: signal.excerpt, collectedAt: event.receivedAt })));
    audit('scan', project, `collected ${signals.length} signal(s) from ${query.from} to ${query.to}${collected.length > kept.length ? `; ${collected.length - kept.length} over the cap were left out` : ''}`);
    log.info({ project, signals: signals.length }, 'risk scan complete');
    if (signals.length === 0) return { status: 'skipped', reason: `no signals for ${project} in the window` };
    return { status: 'done', output: { project, from: query.from, to: query.to, signals, truncated: collected.length - kept.length } satisfies ScanOutput };
  };

  const signalReview = async (input: StepContext): Promise<EngineStepResult> => {
    const { signals } = need<ScanOutput>(input, 'scan');
    const gateId = newGateId(RISK_CAPTURE_ID, `${event.id}-signals`);
    await deps.gates.open(
      { id: gateId, workflowId: RISK_CAPTURE_ID, stepId: 'signal-review', correlationId: event.correlationId, policy, items: signals.map((signal) => ({ id: signal.id, type: SIGNAL_ITEM_TYPE, payload: { title: signal.title, excerpt: signal.excerpt, source: signal.source }, hash: '', origin: 'workflow' as const })) },
      { resume: { workflowId: RISK_CAPTURE_ID, stepId: 'signal-review', event: redacted, previous: { ...input.previous } } },
    );
    log.info({ gateId, items: signals.length }, 'signals waiting at the signal-review gate');
    return { status: 'paused', gateId };
  };

  const score = async (input: StepContext): Promise<EngineStepResult> => {
    const gate = confirmedGate(input, 'signal-review');
    if (!gate) return { status: 'failed', reason: 'signal-review gate is not confirmed', retryable: false };
    const output: ScoreOutput = { scored: [], belowThreshold: [], invalid: [] };
    for (const item of gate.items) {
      const parsed = signalPayloadSchema.safeParse(item.payload);
      if (!parsed.success) {
        output.invalid.push(item.id);
        audit('score', item.id, 'not scored: the reviewed signal does not match the signal shape');
        continue;
      }
      const signal: ScanSignal = { id: item.id, ...parsed.data, title: maskSignalText(parsed.data.title), excerpt: maskSignalText(parsed.data.excerpt) };
      let result: RiskScore;
      try {
        result = await scoreSignal(deps.model, { signalId: signal.id, title: signal.title, excerpt: signal.excerpt }, deps.taxonomy, input.signal);
      } catch (error) {
        /** The engine rethrows a thrown step, which would lose the run; a failed attempt is retried and then held for a person. */
        return { status: 'failed', reason: `model call failed while scoring ${signal.id}: ${redactText(error instanceof Error ? error.message : 'unknown error')}` };
      }
      if (result.status === 'scored' && result.score < deps.minScore) {
        output.belowThreshold.push(signal.id);
        audit('score', signal.id, `scored ${result.score} (${result.priority}); below the minimum ${deps.minScore}, not drafted`);
        continue;
      }
      output.scored.push({ signal, score: result });
      audit('score', signal.id, result.status === 'scored' ? `scored ${result.score} (${result.priority}) as ${result.category}` : `unclear: ${result.reasons.join('; ')}`);
    }
    return { status: 'done', output };
  };

  const draft = async (input: StepContext): Promise<EngineStepResult> => {
    const { scored } = need<ScoreOutput>(input, 'score');
    const drafts: DraftPayload[] = [];
    for (const item of scored) {
      const payload = draftFor(item, deps);
      const dryRun = await deps.ticket.create(ticketDraft(payload, deps, event.correlationId), { dryRun: true });
      drafts.push({ ...payload, warnings: [...payload.warnings, ...dryRun.warnings] });
      audit('draft', item.signal.id, `drafted with ${payload.warnings.length + dryRun.warnings.length} warning(s)`);
    }
    if (drafts.length === 0) return { status: 'skipped', reason: 'no signal reached the draft step' };
    return { status: 'done', output: { drafts } satisfies DraftOutput };
  };

  const ticketReview = async (input: StepContext): Promise<EngineStepResult> => {
    const { drafts } = need<DraftOutput>(input, 'draft');
    const gateId = newGateId(RISK_CAPTURE_ID, `${event.id}-tickets`);
    await deps.gates.open(
      { id: gateId, workflowId: RISK_CAPTURE_ID, stepId: 'ticket-review', correlationId: event.correlationId, policy, items: drafts.map((payload) => ({ id: `draft-${payload.signalId}`, type: DRAFT_ITEM_TYPE, payload, hash: '', origin: 'workflow' as const })) },
      { resume: { workflowId: RISK_CAPTURE_ID, stepId: 'ticket-review', event: redacted, previous: { ...input.previous } } },
    );
    log.info({ gateId, items: drafts.length }, 'ticket drafts waiting at the ticket-review gate');
    return { status: 'paused', gateId };
  };

  const create = async (input: StepContext): Promise<EngineStepResult> => {
    const gate = confirmedGate(input, 'ticket-review');
    if (!gate) return { status: 'failed', reason: 'ticket-review gate is not confirmed', retryable: false };
    const output: CreateOutput = { created: [], failed: [] };
    for (const item of gate.items) {
      const parsed = draftPayloadSchema.safeParse(item.payload);
      const signalId = parsed.success ? parsed.data.signalId : item.id;
      if (!parsed.success) {
        output.failed.push({ signalId, reason: 'reviewed draft does not match the draft shape' });
        audit('create_failed', item.id, 'reviewed draft does not match the draft shape');
        continue;
      }
      try {
        const ref = await deps.ticket.create(ticketDraft(parsed.data, deps, event.correlationId));
        output.created.push({ signalId, ref: ref.ref, url: ref.url });
        audit('create', ref.ref, `created from ${signalId}; confirmed by ${gate.confirmedBy}`);
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 200) : 'unknown error';
        output.failed.push({ signalId, reason });
        audit('create_failed', signalId, reason);
      }
    }
    log.info({ created: output.created.length, failed: output.failed.length }, 'risk tickets created');
    return { status: 'done', output };
  };

  return {
    definition: riskCaptureWorkflow,
    steps: {
      scan: { id: 'scan', run: scan },
      'signal-review': { id: 'signal-review', run: signalReview },
      score: { id: 'score', run: score },
      draft: { id: 'draft', run: draft },
      'ticket-review': { id: 'ticket-review', run: ticketReview },
      create: { id: 'create', run: create },
    },
    /** `create` runs once: a retry after a partial success would file the same ticket twice. */
    attempts: { score: 2 },
    quarantine: async (request) => {
      log.warn({ stepId: request.stepId, cause: request.cause, attempts: request.attempts }, 'risk-capture stopped for human review');
      return { stepId: request.stepId, cause: request.cause };
    },
  };
}

export async function runRiskCapture(event: WorkEvent, deps: RiskCaptureDeps, options: RunOptions): Promise<RunResult<unknown>> {
  return runWorkflow(createRiskCaptureRuntime(event, deps) as WorkflowRuntime<unknown>, event, options);
}

/** For resumeFromGate after either gate: the stored resume point names which step to re-enter after. */
export function riskCaptureFactory(deps: RiskCaptureDeps): RuntimeFactory {
  return (workflowId, event) => (workflowId === RISK_CAPTURE_ID ? (createRiskCaptureRuntime(event, deps) as WorkflowRuntime<unknown>) : undefined);
}

/** How many drafts a confirm of this gate would create: every item not rejected in the audit log. */
export async function pendingTicketCount(store: Pick<GateStore, 'get' | 'audit'>, gateId: string): Promise<{ gate: Gate; count: number; question: string }> {
  const gate = await store.get(gateId);
  if (!gate) throw new GateRefusedError(gateId, 'gate not found');
  if (gate.stepId !== 'ticket-review') throw new GateRefusedError(gateId, 'not a ticket-review gate');
  const rejected = new Set((await store.audit(gateId)).filter((entry) => entry.decision === 'reject').map((entry) => entry.itemId));
  const count = gate.items.filter((item) => !rejected.has(item.id)).length;
  return { gate, count, question: `Create ${count} ticket${count === 1 ? '' : 's'}?` };
}

/**
 * The final yes for ticket creation. The approver answers with the number they were shown, so a stale screen
 * or a late edit cannot create a different number of tickets than the person agreed to.
 */
export async function confirmTicketCreation(store: Pick<GateStore, 'get' | 'audit' | 'confirm'>, riskStore: Pick<RiskSignalStore, 'appendAudit'>, gateId: string, approver: Approver, answeredCount: number): Promise<Gate> {
  const { gate, count, question } = await pendingTicketCount(store, gateId);
  if (answeredCount !== count) throw new GateRefusedError(gateId, `confirmation was for ${answeredCount} ticket(s) but ${count} would be created`);
  const confirmed = await store.confirm(gateId, approver);
  riskStore.appendAudit({ who: approver.id, correlationId: gate.correlationId, action: 'confirm', subject: gateId, detail: `${question} yes` });
  return confirmed;
}
