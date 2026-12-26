import { RunRegistry } from '../workflows/run-registry';
import { CHECK_EVERY_MS, wireScans } from '../scan/wire';
import { aeepInboundRouters, composeAeepPrGateway } from './aeep-pr-composition';
import { limitAeepInboundServerTimes } from './aeep-inbound-http';
import '../lib/node-guard';
import { explainSystemError } from '../lib/explain-error';
import { loadEnvFiles } from '../lib/load-env';
import { layerDefinition } from '../definition/apply';
import { planStageStartupProblems, type PlanStageSettings } from '../definition/plan-section';
import type { PlanOptions } from '../workflows/plan-stage';
import { planStanding, reconcilePlans, resumeFinishedIn } from '../workflows/plan-resume';
import { finishExpiredRuns, startPlanExpirySweep } from '../workflows/plan-expiry';
import type { GateStore } from '../gate/types';
import type { NotifyPort } from '../ports/notify';
import type { Server } from 'node:http';
import { streamCommand } from '../adapters/agent/stream-command';
import { buildAgentRunner, buildDecision, buildModels } from '../adapters/registry';
import { workspacePathFor } from '../adapters/agent/workspace-path';
import { ConfigError, loadConfig, parseVerifyCommands, protectedPathPrefix, type Config } from '../config/env';
import { runCommand } from '../lib/run-command';
import { createLogger, type Logger } from '../logging/logger';
import { wireCostTracking } from '../cost';
import type { EventSink } from '../ports/run-event';
import { fanOutSink } from '../events/sink';
import { otelSinkFromConfig } from '../events/otel-sink';
import { wireIntakeExtras } from '../events/wire';
import { alreadyRecordedFor, jobRebuilder, wireIntakeDurability, workItemRecord } from '../ledger/wire';
import { Reflector } from '../memory/reflector';
import { PersonaLoadError } from '../personas';
import { PricingLoadError } from '../cost/pricing';
import { SQLiteMemoryStore } from '../memory/sqlite-store';
import { GitWorkspace } from '../vcs/git-workspace';
import { createPullRequestOpener } from '../vcs/pull-request';
import { createApp } from './app';
import { guardAgentRunner, wirePersonasAndHooks } from './personas-hooks';
import { wireEdges } from './edges';
import { JobQueue } from './job-queue';
import { processTicket, type PipelineDeps } from './pipeline';
import { afterRun } from './write-back';
import { AzureStorageQueueAdapter } from '../adapters/queue/azure-storage-queue';
import { runBlindTests } from '../workflows/blind-test-run';
import { costRouters } from '../cost/http';
import { inboxRouters } from '../inbox/http';
import { loadPrTemplate } from '../pr-templates/loader';
import { prTemplatesRouters } from '../pr-templates/http';
import type { QueuePort } from '../ports/queue';
import { createAgentReviewGate } from './agent-review';
import { createFailureClassifier, createReviewGate } from './review';
import { triageWorkItem } from './triage';
import type { WorkItem } from '../ports/work-item';
import { createVerifier } from './verify';
import path from 'node:path';
import { improveProposeCommand } from '../cli/commands/improve';
import { resolveEnvFilePath } from '../cli/env-file';
import { buildNotifyAdapter } from '../adapters/notify';
import { chatStartupWarnings } from '../adapters/source';
import { openLedgerJobs, startImproveTimer } from '../improve/timer';
import { instructionLoadRecorder } from '../improve/instruction-loads';
import type { LabelCache } from '../improve/classify';
import { scoringFor } from '../scorers/sink';

/** Builds every dependency from config. Shared by the server and the offline sample run. */
export function wire(config: Config, logger: Logger) {
  const cost = wireCostTracking(config, logger);
  const models = cost.meterModels(buildModels(config, logger));
  const decision = buildDecision(config, models, logger);
  const memory = new SQLiteMemoryStore(config.SQLITE_DB_PATH, { journalMode: config.SQLITE_JOURNAL_MODE, logger });
  const reflector = new Reflector(memory, async (prompt) => (await models.complete(prompt, { tier: 'low', json: true, temperature: 0.1 })).text, logger);
  const workspace = new GitWorkspace({ repoPath: config.REPO_PATH, baseBranch: config.BASE_BRANCH, provider: config.VCS_PROVIDER, token: config.VCS_TOKEN, author: { name: config.COMMIT_AUTHOR_NAME, email: config.COMMIT_AUTHOR_EMAIL } }, runCommand);
  const vcsProvider = config.VCS_PROVIDER;
  const openPullRequest =
    vcsProvider === 'none'
      ? undefined
      : createPullRequestOpener(
          { provider: vcsProvider, baseBranch: config.BASE_BRANCH, timeoutMs: 120_000, token: config.VCS_TOKEN, orgUrl: config.VCS_ORG_URL, project: config.VCS_PROJECT, repository: config.VCS_REPOSITORY },
          runCommand,
        );
  const { personas, hooks } = wirePersonasAndHooks(config, logger);
  const launchAgent = guardAgentRunner(cost.meterAgent(buildAgentRunner(config, streamCommand)), personas, runCommand, { directory: config.REFUSED_WORK_DIR, logger });
  const pipelineDeps: PipelineDeps = {
    logger,
    personas,
    hooks,
    memory,
    workspace,
    launchAgent,
    openPullRequest,
    maxAttempts: config.MAX_ATTEMPTS,
    agentIdleTimeoutMs: config.AGENT_IDLE_TIMEOUT_MS,
    stopOnNoProgress: config.HEAL_STOP_ON_NO_PROGRESS,
    reuseAgentSession: config.AGENT_REUSE_SESSION,
    deliveryCheck: config.DELIVERY_CHECK_COMMANDS.trim() === '' ? undefined : createVerifier(parseVerifyCommands(config.DELIVERY_CHECK_COMMANDS), runCommand, config.DELIVERY_CHECK_TIMEOUT_MS),
    agentResources: config.AGENT_RESOURCES,
    baselineCheck: config.BASELINE_CHECK ? createVerifier(parseVerifyCommands(config.VERIFY_COMMANDS), runCommand, config.VERIFY_TIMEOUT_MS) : undefined,
    prepare: config.PREPARE_COMMANDS.trim() === '' ? undefined : createVerifier(parseVerifyCommands(config.PREPARE_COMMANDS), runCommand, config.PREPARE_TIMEOUT_MS),
    changeRiskMode: config.CHANGE_RISK_MODE,
    protectedPrefixes: config.HOOK_PROTECTED_PATHS.map((glob) => protectedPathPrefix(glob) ?? glob),
    workspacePathFor: (ticketId) => workspacePathFor(config.REPO_PATH, ticketId),
    blindTests: config.INDEPENDENT_TESTS
      ? (item, workspacePath) => runBlindTests(item, launchAgent, runCommand, { agentName: `blind-${item.id}`, tier: 'low', workspacePath, testCommand: { command: 'npx', args: ['vitest', 'run'] }, timeoutMs: config.INDEPENDENT_TESTS_TIMEOUT_MS })
      : undefined,
    prTemplate: config.PR_TEMPLATES_DIR !== undefined && config.PR_TEMPLATE !== undefined ? loadPrTemplate(config.PR_TEMPLATES_DIR, config.PR_TEMPLATE) : undefined,
    triage: (item: WorkItem) => triageWorkItem(item, decision, { needsCode: config.DECISION_NEEDS_CODE_THRESHOLD, minConfidence: config.DECISION_MIN_CONFIDENCE }, logger),
    verify: createVerifier(parseVerifyCommands(config.VERIFY_COMMANDS), runCommand, config.VERIFY_TIMEOUT_MS),
    classifyFailure: createFailureClassifier(decision, logger),
    review: config.REVIEWER_ADAPTER === 'persona-agent' ? createAgentReviewGate(config.REVIEW_PANEL.length > 0 ? config.REVIEW_PANEL : ['reviewer'], launchAgent, config.REVIEW_MAX_REASKS) : createReviewGate(decision, { approve: config.DECISION_REVIEW_THRESHOLD, flaw: config.DECISION_FLAW_THRESHOLD }, logger),
    distil: (input) => reflector.distil(input),
  };
  return { memory, workspace, pipelineDeps, decisionId: decision.id, models, cost, personas };
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function main(): void {
  const loaded = loadEnvFiles();
  // The shell and .env before the definition is layered in: the improvement report needs to know which values factory.json did not set.
  const settingsWithoutDefinition = { ...process.env };
  const definition = layerDefinition(process.env, process.cwd());
  let config: Config;
  try {
    if (definition.state === 'invalid') throw new ConfigError(definition.problems);
    Object.assign(process.env, definition.env);
    config = loadConfig(process.env);
    const planProblems = planStageStartupProblems(config, definition.state === 'loaded' ? definition.plan : undefined);
    if (planProblems.length > 0) throw new ConfigError(planProblems);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const logger = createLogger(config.LOG_LEVEL);
  if (definition.state === 'loaded') logger.info({ name: definition.name, applied: definition.applied.length, overridden: definition.overridden.length }, 'factory definition loaded');
  if (loaded.retired !== undefined) logger.warn({ file: loaded.retired.path, fix: loaded.retired.fix }, 'factory.env is no longer read: its settings belong in .env');
  for (const warning of chatStartupWarnings(config)) logger.warn({ fix: warning.fix }, warning.message);
  if (config.scansDisabled.length > 0) logger.warn({ problems: config.scansDisabled, fix: 'npm run factory -- doctor' }, 'scans are off: SCAN_ENABLED=true but the scan setup is not finished');
  let wired: ReturnType<typeof wire>;
  try {
    wired = wire(config, logger);
  } catch (error) {
    if (error instanceof PersonaLoadError || error instanceof PricingLoadError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    const explained = explainSystemError(error);
    if (explained !== undefined) {
      process.stderr.write(`could not start: ${explained}\n`);
      process.exit(1);
    }
    throw error;
  }
  const { memory, workspace, decisionId, models, cost } = wired;
  const pipelineDeps = definition.state === 'loaded' ? { ...wired.pipelineDeps, configVersion: definition.name } : wired.pipelineDeps;
  const durability = wireIntakeDurability(config, logger);
  // Off unless IMPROVE_PROPOSE_TARGETS names a target: with it empty no table is made and nothing is written (ADR 0147).
  // It describes what was parsed at start, never a fresh read, and writes only once the listener is up.
  const instructionLoads = instructionLoadRecorder(config, { personas: wired.personas, definition: definition.state === 'loaded' ? { definition: definition.definition, sha256: definition.sha256 } : undefined }, logger);
  const queue = new JobQueue(logger, { ledger: durability.ledger, scaleSignal: scaleSignalFor(config) });
  const intake = wireIntakeExtras(config, logger);
  const registry = new RunRegistry();
  // Off by default: the exporter exists only when OTEL_EXPORT_ENABLED is true and the endpoint is set (ADR 0141). It sits beside the log, never in front of it.
  const otel = otelSinkFromConfig(config, logger);
  const withOtel = (sink: EventSink): EventSink => (otel === undefined ? sink : fanOutSink(sink, otel));
  const eventedDeps: PipelineDeps = { ...pipelineDeps, events: withOtel(cost.wrapSink(scoringFor(config)(intake.eventLog))), registry };
  // Off (the default) composes nothing, mounts no inbound route and passes no periodic task, so the tick is exactly as
  // before. No host exists yet, so with the switch on this fails closed and logs what is missing.
  const aeep = composeAeepPrGateway({ enabled: config.AEEP_PR_GATEWAY_ENABLED, gatewayAuthorId: config.AEEP_GATEWAY_AUTHOR_ID,
    ledger: durability.ledger, host: undefined, tickEveryMs: CHECK_EVERY_MS, logger });
  const scans = wireScans(config, logger, {
    ...(aeep.status === 'on' ? { everyTick: aeep.tick } : {}),
    runAgent: pipelineDeps.launchAgent,
    isBusy: () => queue.size > 0,
    submit: (item) => queue.enqueue(item.id, () => processTicket(item, eventedDeps), workItemRecord(item, 'scan')),
  });
  const runFinished = (runId: string): boolean | undefined => {
    const run = intake.eventLog.getRun(runId);
    return run === undefined ? undefined : run.events.some((event) => event.type === 'run.finished');
  };
  const edges = wireEdges({ config, logger, models, pipelineDeps: eventedDeps, registry, queue, events: withOtel(intake.eventLog), steers: durability.ledger, planJobs: durability.ledger, runFinished });
  if (config.RETRIEVAL_DOCS_DIR !== undefined) eventedDeps.retrieveDocs = edges.retrieveDocs;
  let shuttingDown = false;
  let repoReady = false;

  workspace
    .ensureClone(config.REPO_URL)
    .then(() => {
      repoReady = true;
    })
    .catch((error: unknown) => {
      logger.error({ reason: error instanceof Error ? error.message : 'unknown' }, 'could not clone the target repository; staying not ready');
    });

  const webhookPlan = webhookPlanOptions(definition.state === 'loaded' ? definition.plan : undefined, { gates: edges.gates, gateExpiryHours: config.GATE_EXPIRY_HOURS, notify: () => buildNotifyAdapter(config), ...(durability.ledger === undefined ? {} : { resumeFinished: resumeFinishedIn({ gates: edges.gates, jobs: durability.ledger }) }) });
  // Set only with the plan stage on; the startup checks make the job ledger a must then.
  const planLedger = webhookPlan === undefined ? undefined : durability.ledger;
  const runWorkItemWith = (plan: PlanOptions | undefined) => afterRun((item: WorkItem) => processTicket(item, eventedDeps, plan), edges.writeBackWorkItem);
  const runWebhookItem = runWorkItemWith(webhookPlan);
  const runRecoveredScanItem = runWorkItemWith(undefined);

  const app = createApp({
    logger,
    webhookSecret: config.WEBHOOK_SECRET,
    bodyLimit: config.REQUEST_BODY_LIMIT,
    isReady: () => !shuttingDown && repoReady && memory.isHealthy(),
    templates: intake.templates,
    events: intake.events === undefined ? undefined : { ...intake.events, jobs: durability.ledger, scans: config.SCAN_ENABLED ? scans.store : undefined, queuePausedBy: () => queue.paused, liveProgress: () => registry.lastProgress(), metrics: { jobs: durability.ledger, steers: durability.ledger, runEvents: intake.eventLog, gates: edges.gates, costs: config.COST_PRICING_PATH === undefined ? undefined : cost, retention: { jobsDays: config.JOB_LEDGER_ENABLED ? config.JOB_LEDGER_RETENTION_DAYS : undefined, eventsDays: config.EVENTS_RETENTION_DAYS } } },
    inbound: { sources: edges.sources, submit: edges.submitEvent, ...withAlreadyRecorded(alreadyRecordedFor(durability.ledger, config.DELIVERY_ID_TTL_MINUTES)) },
    extraRouters: [edges.gateRouter, edges.scanRouter, edges.stopRouter, ...costRouters(cost, intake.events?.readToken), ...inboxRouters({ gates: edges.gates, jobs: durability.ledger }, intake.events?.readToken), ...prTemplatesRouters(config.PR_TEMPLATES_DIR, intake.events?.readToken), ...aeepInboundRouters(aeep)],
    intake: durability.intake,
    submit: planLedger === undefined
      ? (item) => queue.enqueue(item.id, () => runWebhookItem(item), workItemRecord(item, 'webhook'))
      : async (item) => {
          const standing = await planStanding(item.id, { gates: edges.gates, jobs: planLedger });
          if (standing.state === 'waiting') return 'duplicate';
          // A confirm whose resume was never written: the ticket goes on through that resume, not through a new plan.
          if (standing.state === 'resume_missing' && standing.decision === 'revise') {
            return (await edges.onPlanRejected({ id: standing.gateId, correlationId: item.id })) === 'refused' ? 'closed' : 'duplicate';
          }
          if (standing.state === 'resume_missing') return edges.queuePlanResume(standing.gateId, item.id) === 'closed' ? 'closed' : 'duplicate';
          return queue.enqueue(item.id, () => runWebhookItem(item), workItemRecord(item, 'webhook'));
        },
  });
  queue.recover(jobRebuilder({ runWorkItem: (item, origin) => (origin === 'webhook' ? runWebhookItem(item) : runRecoveredScanItem(item)), runEvent: edges.runEvent, runPlanResume: edges.runPlanResume }));
  // After recovery, so a resume row the ledger rebuilt keeps its key and this sweep leaves it.
  if (planLedger !== undefined) {
    void reconcilePlans({ gates: edges.gates, jobs: planLedger }, (gateId, ticketId, decision) => edges.queuePlanResume(gateId, ticketId, decision), edges.onPlanRejected)
      .then((count) => {
        if (count > 0) logger.warn({ count }, 'queued the follow-up of answered plan gates whose job was missing');
      })
      .catch((error: unknown) => {
        logger.error({ reason: error instanceof Error ? error.message : 'unknown' }, 'plan sweep at startup failed; it runs again at the next start, and a re-delivered ticket queues its own missing resume');
      });
    void finishExpiredRuns(edges.gates, withOtel(intake.eventLog), runFinished).catch((error: unknown) => {
      logger.error({ reason: error instanceof Error ? error.message : 'unknown' }, 'finishing the runs of expired plan gates at startup failed; it runs again at the next start');
    });
  }

  // With the stage off no plan gate exists, so no sweep starts and the timers are as before.
  const stopPlanExpiry = planLedger === undefined ? () => undefined : startPlanExpirySweep(edges.gates, logger);
  scans.start();
  // Kept across ticks so a run the model already answered is not paid for again; used only with IMPROVE_CLASSIFY_OPEN_PR (ADR 0135, Amendment 4).
  const improveLabels: LabelCache = new Map();
  // shuttingDown flips before the queue drains, long before improve.stop(), so the pull request check reads it too.
  const improveStillIdle = (stillIdle: () => boolean): boolean => {
    if (!shuttingDown) return stillIdle();
    logger.info('timed improvement report skipped before the pull request: the gateway is shutting down');
    return false;
  };
  const improve = startImproveTimer(
    { hours: config.IMPROVE_PROPOSE_HOURS, openPr: config.IMPROVE_PROPOSE_OPEN_PR },
    {
      // The gateway's own database, as it opened it; its connections keep the WAL side files in place, so no copy is made (ADR 0135, Amendment 1).
      run: (openPr, stillIdle) => improveProposeCommand({ cwd: process.cwd(), env: settingsWithoutDefinition, envFile: resolveEnvFilePath(undefined, settingsWithoutDefinition, process.cwd()) }, { openPr, fromGateway: true, database: path.resolve(config.SQLITE_DB_PATH), models, trackCost: (work) => cost.trackRun('factory-improve', work), spendReached: () => cost.spend()?.reached === true, deferModelStep: true, stillIdle: () => improveStillIdle(stillIdle), labelCache: improveLabels }),
      notify: buildNotifyAdapter(config),
      logger,
      // Read only before a run that opens a pull request; a ledger read that throws skips that run (ADR 0135, Amendment 2).
      workInProgress: () => ({ queued: queue.size, ledgerOpen: openLedgerJobs(durability.ledger), scanRunning: scans.isRunning() }),
    },
  );
  const server = app.listen(config.PORT, () => {
    logger.info(
      { port: config.PORT, vcs: config.VCS_PROVIDER, decision: decisionId, modelLow: config.models.low.provider, modelHigh: config.models.high.provider, agentRunner: config.AGENT_RUNNER },
      'gateway listening',
    );
    instructionLoads.record();
  });
  /** The inbound AEEP route's deadline starts only once its handler runs, so the listener that mounts it bounds slow headers
   * and slow requests itself. Off (the default) mounts no such route and leaves the server's timeouts as they were. */
  if (aeep.status === 'on') limitAeepInboundServerTimes(server);
  /** `listen()`'s callback can fire from a stale `'listening'` handler state even when the port is in fact taken (seen for real with EADDRINUSE); without this the process logs success and then exits quietly once the event loop empties. */
  server.on('error', (error: NodeJS.ErrnoException) => {
    logger.error({ port: config.PORT, code: error.code, reason: error.message }, 'gateway failed to start listening');
    instructionLoads.forget();
    process.exit(1);
  });

  /** Readiness flips first so the load balancer stops routing, then in-flight work gets SHUTDOWN_TIMEOUT_MS to finish. */
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const serverClosed = closeServer(server);
    const finished = await queue.close(config.SHUTDOWN_TIMEOUT_MS);
    if (!finished) logger.warn('in-flight ticket did not finish before the shutdown timeout');
    server.closeAllConnections();
    await serverClosed;
    await Promise.race([improve.stop(), new Promise((resolve) => setTimeout(resolve, config.SHUTDOWN_TIMEOUT_MS).unref())]);
    stopPlanExpiry();
    scans.close();
    if (aeep.status === 'on') aeep.stop();
    edges.close();
    durability.close();
    instructionLoads.stop();
    await otel?.close();
    cost.close();
    intake.close();
    memory.close();
    logger.info('shutdown complete');
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

/** Only webhook tickets plan (ADR 0130), and always with their gate; no plan section gives undefined, so runs are as before. */
export function webhookPlanOptions(plan: PlanStageSettings | undefined, parts: { gates: Pick<GateStore, 'open' | 'latestFor' | 'get' | 'resumePoint'>; gateExpiryHours: number; notify: () => NotifyPort; resumeFinished?: (gateId: string) => Promise<boolean> }): PlanOptions | undefined {
  if (plan === undefined) return undefined;
  return { maxAttempts: plan.maxAttempts, gate: { store: parts.gates, expiryHours: plan.expiryHours ?? parts.gateExpiryHours, notify: parts.notify(), round: { revision: 0, maxRevisions: plan.maxRevisions }, ...(parts.resumeFinished === undefined ? {} : { resumeFinished: parts.resumeFinished }) } };
}

/** Unset (the default) keeps the gateway always on, as before. Set SCALE_QUEUE_ACCOUNT to let a host scale it to zero between tickets; see docs/decisions/0100-running-cost.md. */
function withAlreadyRecorded(check: ((eventId: string) => boolean) | undefined): { alreadyRecorded?: (eventId: string) => boolean } {
  return check === undefined ? {} : { alreadyRecorded: check };
}

export function scaleSignalFor(config: Pick<Config, 'SCALE_QUEUE_ACCOUNT' | 'SCALE_QUEUE_NAME'>): QueuePort | undefined {
  if (!config.SCALE_QUEUE_ACCOUNT) return undefined;
  return new AzureStorageQueueAdapter(runCommand, { accountName: config.SCALE_QUEUE_ACCOUNT, queueName: config.SCALE_QUEUE_NAME, authMode: 'login', timeoutMs: 15_000 });
}

if (require.main === module) main();
