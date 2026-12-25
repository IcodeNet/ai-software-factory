import type { Router } from 'express';
import { buildNotifyAdapter } from '../adapters/notify';
import { buildSources, type SourceId } from '../adapters/source';
import { buildTicketAdapter } from '../adapters/ticket';
import type { Config } from '../config/env';
import { SqliteDedupeStore } from '../dedupe/sqlite-dedupe';
import fs from 'node:fs';
import { createGateRouter, resumeFromGate, SqliteGateStore } from '../gate';
import { runCommand } from '../lib/run-command';
import type { Logger } from '../logging/logger';
import { buildOwnerChain, loadStaticOwnerMap } from '../owner';
import { RiskSignalStore, startSignalPurge } from '../risk/signal-store';
import { loadTaxonomy } from '../risk/taxonomy';
import { parseTemplate } from '../templates/load';
import type { ModelPort } from '../ports/model';
import type { EventSink } from '../ports/run-event';
import type { LabelledWorkEvent, SourcePort } from '../ports/source';
import type { WorkItem } from '../ports/work-item';
import { GateRefusedError } from '../ports/gate';
import type { Handoff, Workflow } from '../ports/workflow';
import { Fts5Retriever, formatCitation } from '../retrieval';
import type { RetrievedPassage } from '../workflows/agent-resources';
import { DEFAULT_ROUTING_RULES, dispatch, loadRoutingRules, type DispatchOutcome } from '../router';
import { WorkflowCatalog, type WorkflowFactory } from '../workflows/engine';
import { createStopRouter } from './stop-router';
import type { RunRegistry } from '../workflows/run-registry';
import { pendingTicketCount, RISK_CAPTURE_ID, createRiskCaptureRuntime, riskCaptureFactory, riskCaptureWorkflow, type RiskCaptureDeps } from '../workflows/risk-capture';
import { createDefectResponderRuntime, DEFECT_RESPONDER_ID, defectResponderFactory, defectResponderWorkflow, fixWithTicketToPr, type DefectResponderDeps } from '../workflows/defect-responder';
import { createTicketToPrRuntime, TICKET_TO_PR_ID, ticketToPrWorkflow, workItemFromEvent, type PipelineDeps } from '../workflows/ticket-to-pr';
import { eventRecord, planResumeRecord } from '../ledger/wire';
import { onPlanExpired } from '../workflows/plan-expiry';
import { onPlanRejected, revisePlan } from '../workflows/plan-revise';
import type { JobState } from '../ledger/job-ledger';
import { planResumeKey, resumeFinishedIn, resumePlan, writeBackAfterResume, type PlanResumeDeps, type PlanResumeOutcome } from '../workflows/plan-resume';
import { assertPlansValid } from '../workflows/plan-stage';
import type { EnqueueResult, JobQueue } from './job-queue';
import { afterRun, buildWriteBacks, type WriteBack } from './write-back';
import { createScanRouter } from './scan-router';

export interface EdgeWiring {
  /** Ticket text in, cited doc passages out, from the same index the defect responder uses. */
  retrieveDocs: (text: string, signal?: AbortSignal) => Promise<RetrievedPassage[]>;
  sources: ReadonlyMap<SourceId, SourcePort>;
  /** Queues one event for routing and its workflow; the HTTP reply does not wait for the run. */
  submitEvent: (event: LabelledWorkEvent) => EnqueueResult;
  /** Runs one event straight through routing; used to run again the events a restart found unfinished. */
  runEvent: (event: LabelledWorkEvent) => Promise<DispatchOutcome>;
  /** Posts a legacy tracker route ticket's result back on its ticket; undefined unless TICKET_WRITE_BACK=on. */
  writeBackWorkItem?: WriteBack<WorkItem>;
  /** Empty router unless GATE_APPROVE_TOKEN is set. */
  gateRouter: Router;
  /** Starts a risk scan; empty unless risk-capture is configured and GATE_APPROVE_TOKEN is set. */
  scanRouter: Router;
  /** Stops live runs; empty unless GATE_APPROVE_TOKEN is set. */
  stopRouter: Router;
  /** Read by the `/inbox` route for the gates waiting on a person, and by `/metrics/summary` for the gates a person answered. */
  gates: Pick<SqliteGateStore, 'listPending' | 'resumePoint' | 'answeredBetween' | 'open' | 'latestFor' | 'confirmedUnresumed' | 'endedFor' | 'get' | 'wasResumed' | 'expireDue'>;
  /** Runs a confirmed plan's resume job; the ledger rebuilds it with `recovered` true. */
  runPlanResume: (gateId: string, recovered: boolean) => Promise<PlanResumeOutcome>;
  /** Queues a confirmed plan's resume job and logs an enqueue that did not take; returns what the queue said. */
  queuePlanResume: (gateId: string, ticketId: string, decision?: 'confirmed' | 'revise') => EnqueueResult;
  /** A reject's follow-up for a plan gate: a revision job while change requests are left, else the end of the run. */
  onPlanRejected: (gate: { id: string; correlationId: string }) => Promise<'revise' | 'ended' | 'refused' | 'skipped'>;
  close: () => void;
}

export interface EdgeContext {
  config: Config;
  logger: Logger;
  models: Pick<ModelPort, 'complete'>;
  pipelineDeps: PipelineDeps;
  registry: RunRegistry;
  queue: JobQueue;
  events: EventSink;
  /** The job ledger, which keeps accepted steering notes; absent when it is off. */
  steers?: { recordSteer: (runId: string, who: string, noteChars: number) => void } | undefined;
  /** The job ledger again, for moving a waiting plan's ticket row on; absent when it is off. */
  planJobs?: NonNullable<PlanResumeDeps['jobs']> & { latestStateOf(key: string): JobState | undefined };
  /** Whether a run in the event log has its `run.finished` event; undefined when the run is not kept. */
  runFinished?: (runId: string) => boolean | undefined;
}

function handoffsOf(workflows: readonly Workflow[]): Record<string, Handoff> {
  return Object.fromEntries(workflows.flatMap((workflow) => (workflow.handoff ? [[workflow.id, workflow.handoff] as const] : [])));
}

/**
 * Builds the pluggable edges from config: inbound sources, routing, fingerprint dedupe, the human-gate router
 * and the defect-responder workflow. Everything here is off or free by default, so an untouched config keeps the
 * old ticket path as it was.
 */
export function wireEdges(context: EdgeContext): EdgeWiring {
  const { config, logger, models, pipelineDeps, queue, events, registry } = context;
  const sqlite = { journalMode: config.SQLITE_JOURNAL_MODE };

  const sources = buildSources(config, logger);
  // A plan gate that expires ends its ticket's waiting mark; expiry is lazy, so this runs when the gate is next read.
  // An expired plan gate ends its ticket's run: one run.finished event with GATE_EXPIRED, and the waiting row is moved on.
  const gates = new SqliteGateStore(config.SQLITE_DB_PATH, { ...sqlite, onExpired: (gate) => void onPlanExpired(gate, { gates, jobs: context.planJobs, events, ...(context.runFinished === undefined ? {} : { runFinished: context.runFinished }) }).catch((error: unknown) => logger.warn({ gateId: gate.id, reason: error instanceof Error ? error.message : 'unknown' }, 'ending an expired plan run failed')) });
  const retriever = new Fts5Retriever(config.SQLITE_DB_PATH, sqlite);
  if (config.RETRIEVAL_DOCS_DIR) retriever.indexDirectory(config.RETRIEVAL_DOCS_DIR);
  const dedupe = new SqliteDedupeStore(config.SQLITE_DB_PATH, { windowMinutes: config.DEDUPE_WINDOW_MINUTES, journalMode: config.SQLITE_JOURNAL_MODE });

  const ticket = buildTicketAdapter(config);
  const defectDeps: DefectResponderDeps = {
    logger,
    model: models,
    retriever,
    owners: buildOwnerChain({
      ids: config.OWNER_RESOLVERS,
      repoPath: config.REPO_PATH,
      runner: runCommand,
      staticMap: config.OWNER_STATIC_MAP ? loadStaticOwnerMap(config.OWNER_STATIC_MAP) : undefined,
    }),
    notify: buildNotifyAdapter(config),
    ticket,
    gates,
    gateExpiryHours: config.GATE_EXPIRY_HOURS,
    fix: fixWithTicketToPr(pipelineDeps, config.REPO_PATH),
    fixConfidence: config.DEFECT_FIX_CONFIDENCE,
    notifyQuiet: config.NOTIFY_QUIET,
    hypotheses: config.DEFECT_HYPOTHESES,
  };

  const riskStore = new RiskSignalStore(config.SQLITE_DB_PATH, sqlite);
  const stopSignalPurge = startSignalPurge(riskStore, config.RISK_RETENTION_DAYS, config.JOB_LEDGER_PURGE_HOURS, logger);
  const riskDeps = buildRiskDeps(config, { logger, models, riskStore, gates, sources, ticket: defectDeps.ticket });

  const factories: Record<string, WorkflowFactory> = {
    [TICKET_TO_PR_ID]: (event) => createTicketToPrRuntime(workItemFromEvent(event), pipelineDeps).runtime,
    [DEFECT_RESPONDER_ID]: (event) => createDefectResponderRuntime(event, defectDeps),
  };
  if (riskDeps) factories[RISK_CAPTURE_ID] = (event) => createRiskCaptureRuntime(event, riskDeps);
  const catalog = new WorkflowCatalog(factories);

  const rules = config.ROUTING_RULES_PATH === undefined ? DEFAULT_ROUTING_RULES : loadRoutingRules(config.ROUTING_RULES_PATH, catalog.names());
  const handoffs = handoffsOf([ticketToPrWorkflow, defectResponderWorkflow, ...(riskDeps ? [riskCaptureWorkflow] : [])]);

  const writeBacks = buildWriteBacks(config, ticket, logger);
  /** The stored ticket keeps its tracker address, so the resumed run's result is posted on the ticket as for any webhook ticket. */
  const runPlanResume = async (gateId: string, recovered: boolean): Promise<PlanResumeOutcome> => {
    const jobs = context.planJobs === undefined ? {} : { jobs: context.planJobs };
    // One key per gate: a gate ends either confirmed (resume) or rejected (revision), so its id names the round.
    const outcome = (await gates.get(gateId))?.state === 'rejected' ? await revisePlan(gateId, { gates, pipeline: pipelineDeps, notify: defectDeps.notify, ...jobs, ...(context.planJobs === undefined ? {} : { resumeFinished: resumeFinishedIn({ gates, jobs: context.planJobs }) }) }, recovered) : await resumePlan(gateId, { gates, pipeline: pipelineDeps, repoPath: config.REPO_PATH, ...jobs }, recovered);
    await writeBackAfterResume(gateId, outcome, gates, writeBacks.workItem);
    return outcome;
  };
  const queuePlanResume = (gateId: string, ticketId: string, decision: 'confirmed' | 'revise' = 'confirmed'): EnqueueResult => {
    const queued = queue.enqueue(planResumeKey(gateId), () => runPlanResume(gateId, false), planResumeRecord(gateId, ticketId, decision));
    if (queued === 'closed') logger.error({ gateId, ticketId }, 'plan resume not queued (shutting down or the job ledger write failed); it is queued again at the next start');
    return queued;
  };
  const planRejected = (gate: { id: string; correlationId: string }) => onPlanRejected({ ...gate, workflowId: TICKET_TO_PR_ID, stepId: 'plan' }, { gates, ...(context.planJobs === undefined ? {} : { jobs: context.planJobs }), enqueue: (gateId, ticketId) => queuePlanResume(gateId, ticketId, 'revise'), afterCurrentJobs: (settle) => void queue.whenIdle().then(settle) });
  const runOptions = { logger, hooks: pipelineDeps.hooks, personas: pipelineDeps.personas, events, registry };
  const gateRouter = createGateRouter({
    store: gates,
    approveToken: config.GATE_APPROVE_TOKEN,
    logger,
    beforeConfirm: async (gateId, req) => {
      const gate = await gates.get(gateId);
      if (gate?.workflowId === TICKET_TO_PR_ID) assertPlansValid(gate);
      if (gate?.workflowId !== RISK_CAPTURE_ID || gate.stepId !== 'ticket-review') return;
      const { count } = await pendingTicketCount(gates, gateId);
      const answered: unknown = (req.body as { ticketCount?: unknown } | undefined)?.ticketCount;
      if (answered !== count) throw new GateRefusedError(gateId, `send "ticketCount": ${count} to confirm that ${count} ticket(s) will be created`);
    },
    onRejected: async (gate) => {
      if (gate.workflowId === TICKET_TO_PR_ID) await planRejected(gate);
    },
    onConfirmed: async (gate) => {
      // The resume is a queued job, written to the ledger before it runs, so a restart cannot lose it (ADR 0130).
      if (gate.workflowId === TICKET_TO_PR_ID) {
        queuePlanResume(gate.id, gate.correlationId);
        return;
      }
      if (gate.workflowId === RISK_CAPTURE_ID && gate.stepId === 'ticket-review') {
        const { question } = await pendingTicketCount(gates, gate.id);
        riskStore.appendAudit({ who: gate.confirmedBy ?? 'unknown', correlationId: gate.correlationId, action: 'confirm', subject: gate.id, detail: `${question} yes` });
      }
      const runtimeFor = gate.workflowId === RISK_CAPTURE_ID && riskDeps ? riskCaptureFactory(riskDeps) : defectResponderFactory(defectDeps);
      await resumeFromGate(gate.id, { store: gates, runtimeFor, options: runOptions });
    },
  });

  const runEvent = afterRun((event: LabelledWorkEvent): Promise<DispatchOutcome> => dispatch(event, { rules, catalog, dedupe, logger, handoffs, events, hooks: pipelineDeps.hooks, personas: pipelineDeps.personas, registry }), writeBacks.event);
  const submitEvent = (event: LabelledWorkEvent): EnqueueResult => queue.enqueue(event.id, () => runEvent(event), eventRecord(event));

  return {
    retrieveDocs: async (text, signal) => (await retriever.query({ text, kinds: ['file', 'runbook', 'adr'], limit: 4 }, signal)).items.map((hit) => ({ citation: formatCitation(hit), text: hit.text })),
    sources,
    submitEvent,
    runEvent,
    ...(writeBacks.workItem === undefined ? {} : { writeBackWorkItem: writeBacks.workItem }),
    gateRouter,
    scanRouter: createScanRouter({ token: riskDeps ? config.GATE_APPROVE_TOKEN : undefined, projects: riskDeps?.projects ?? [], submitEvent }),
    stopRouter: createStopRouter({ registry, queue, token: config.GATE_APPROVE_TOKEN, logger, steers: context.steers }),
    gates,
    runPlanResume,
    queuePlanResume,
    onPlanRejected: planRejected,
    close: () => {
      stopSignalPurge();
      riskStore.close();
      dedupe.close();
      retriever.close();
      gates.close();
    },
  };
}

interface RiskWiringParts {
  logger: Logger;
  models: Pick<ModelPort, 'complete'>;
  riskStore: RiskSignalStore;
  gates: SqliteGateStore;
  sources: ReadonlyMap<SourceId, SourcePort>;
  ticket: RiskCaptureDeps['ticket'] | undefined;
}

/** Off unless RISK_TAXONOMY_PATH is set. A bad taxonomy or template stops startup instead of running unchecked. */
function buildRiskDeps(config: Config, parts: RiskWiringParts): RiskCaptureDeps | undefined {
  if (config.RISK_TAXONOMY_PATH === undefined) return undefined;
  if (config.RISK_TICKET_TEMPLATE === undefined) throw new Error('RISK_TICKET_TEMPLATE is required when RISK_TAXONOMY_PATH is set');
  const template = parseTemplate(fs.readFileSync(config.RISK_TICKET_TEMPLATE, 'utf8'), config.RISK_TICKET_TEMPLATE);
  if (!template.ok) throw new Error(`risk ticket template is invalid: ${template.issues.join('; ')}`);
  if (!parts.ticket) throw new Error('risk-capture needs a ticket adapter');
  return {
    logger: parts.logger,
    sources: [...parts.sources.values()],
    projects: config.RISK_PROJECTS,
    store: parts.riskStore,
    gates: parts.gates,
    gateExpiryHours: config.GATE_EXPIRY_HOURS,
    model: parts.models,
    taxonomy: loadTaxonomy(config.RISK_TAXONOMY_PATH),
    minScore: config.RISK_MIN_SCORE,
    ticket: parts.ticket,
    template: template.template,
    ticketProject: config.RISK_TICKET_PROJECT,
    ticketType: config.RISK_TICKET_TYPE,
  };
}
