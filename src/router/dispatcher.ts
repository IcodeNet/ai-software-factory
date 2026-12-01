import type { RunRegistry } from '../workflows/run-registry';
import type { HookRunner } from '../hooks/runner';
import type { Logger } from '../logging/logger';
import type { DedupeStore } from '../dedupe/sqlite-dedupe';
import type { PersonaRegistry } from '../ports/persona';
import type { EventSink } from '../ports/run-event';
import type { LabelledWorkEvent } from '../ports/source';
import type { ChainState, Handoff } from '../ports/workflow';
import { workEventSchema } from '../ports/work-event';
import type { RunResult, WorkflowCatalog } from '../workflows/engine';
import { LOG_ONLY_WORKFLOW, route, type RoutingRules, type TriageBucket } from './rules';

/** The port's documented default when a hand-off names no limit of its own. */
export const DEFAULT_HOP_LIMIT = 3;

export type HandoffRefusal = 'hop_limit' | 'cycle';

/** What happened to each event, in order. Ids and names only: no titles, bodies or raw payloads. */
export type TrailEntry =
  | { kind: 'rejected'; eventId: string; issues: string[] }
  | { kind: 'dropped_duplicate'; eventId: string; firstEventId: string; duplicates: number }
  | { kind: 'routed'; eventId: string; ruleId: string; workflow: string }
  | { kind: 'logged'; eventId: string; ruleId: string; bucket?: TriageBucket; reason?: string }
  | { kind: 'escalated'; eventId: string; ruleId: string; workflow: string; seen: number }
  | { kind: 'ran'; eventId: string; workflow: string; status: RunResult<unknown>['status'] }
  | { kind: 'handoff'; fromWorkflow: string; toWorkflow: string; eventId: string; hops: number }
  | { kind: 'handoff_refused'; fromWorkflow: string; toWorkflow: string; reason: HandoffRefusal; hops: number }
  | { kind: 'handoff_deferred'; fromWorkflow: string; toWorkflow: string; reason: string };

/** Lets a workflow put what it produced (for example a ticket ref) into the handed-off event. */
export type HandoffShaper = (parent: LabelledWorkEvent, result: RunResult<unknown>, handoff: Handoff) => Partial<Pick<LabelledWorkEvent, 'title' | 'body' | 'links' | 'labels'>>;

export interface DispatcherDeps {
  rules: RoutingRules;
  catalog: Pick<WorkflowCatalog, 'run'>;
  dedupe: Pick<DedupeStore, 'claim'>;
  logger: Logger;
  /** Hand-off per workflow id, taken from each Workflow definition. A workflow with no entry never hands off. */
  handoffs?: Readonly<Record<string, Handoff>>;
  shapeHandoff?: Readonly<Record<string, HandoffShaper>>;
  events?: EventSink;
  registry?: RunRegistry;
  hooks?: HookRunner;
  personas?: Pick<PersonaRegistry, 'get'>;
  now?: () => Date;
}

export interface DispatchOutcome {
  trail: TrailEntry[];
  results: Array<RunResult<unknown>>;
}

interface Pending {
  event: LabelledWorkEvent;
  chain: ChainState;
  /** Set for a hand-off: the target is named by the hand-off, so the rules are not consulted again. */
  target?: string;
}

function shouldHandOff(handoff: Handoff, result: RunResult<unknown>): boolean | 'deferred' {
  if (result.status === 'not_triggered') return false;
  if (handoff.when === 'always') return true;
  if (handoff.when === 'on_success') return result.status === 'completed';
  return result.status === 'paused' ? 'deferred' : result.status === 'completed';
}

/**
 * Routes one event and follows its hand-offs. Every event, handed-off ones included, passes the fingerprint
 * window first. A hand-off is refused when it would pass the hop limit or visit a workflow already in the chain.
 */
export async function dispatch(input: LabelledWorkEvent, deps: DispatcherDeps): Promise<DispatchOutcome> {
  const now = deps.now ?? (() => new Date());
  const trail: TrailEntry[] = [];
  const results: Array<RunResult<unknown>> = [];
  const queue: Pending[] = [{ event: input, chain: { correlationId: input.correlationId, hops: input.hops, hopLimit: DEFAULT_HOP_LIMIT, visited: [] } }];

  for (let pending = queue.shift(); pending !== undefined; pending = queue.shift()) {
    const { event, chain } = pending;
    const log = deps.logger.child({ eventId: event.id, correlationId: event.correlationId, source: event.source });
    const checked = workEventSchema.safeParse(event);
    if (!checked.success) {
      const issues = checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
      trail.push({ kind: 'rejected', eventId: event.id, issues });
      log.warn({ issues }, 'event rejected before routing');
      continue;
    }
    const claim = deps.dedupe.claim(event.fingerprint, event.id);
    // The same event id holding the fingerprint is a restart re-running it, not a second alert.
    if (claim.duplicate && claim.firstEventId !== event.id) {
      trail.push({ kind: 'dropped_duplicate', eventId: event.id, firstEventId: claim.firstEventId, duplicates: claim.duplicates });
      log.info({ firstEventId: claim.firstEventId, duplicates: claim.duplicates }, 'duplicate event dropped');
      const quiet = pending.target === undefined ? route(deps.rules, event) : undefined;
      /** Repeats count from the first sighting, so `after: 3` fires on the third event: the first plus two duplicates. */
      if (quiet?.workflow === LOG_ONLY_WORKFLOW && quiet.escalate !== undefined && claim.duplicates + 1 === quiet.escalate.after) {
        trail.push({ kind: 'escalated', eventId: event.id, ruleId: quiet.ruleId, workflow: quiet.escalate.workflow, seen: claim.duplicates + 1 });
        log.warn({ ruleId: quiet.ruleId, workflow: quiet.escalate.workflow, seen: claim.duplicates + 1 }, 'quiet alert repeated; escalating');
        const escalated = await deps.catalog.run(quiet.escalate.workflow, event, { logger: deps.logger, hooks: deps.hooks, personas: deps.personas, events: deps.events, registry: deps.registry });
        results.push(escalated);
        trail.push({ kind: 'ran', eventId: event.id, workflow: quiet.escalate.workflow, status: escalated.status });
      }
      continue;
    }

    const decision = pending.target === undefined ? route(deps.rules, event) : { ruleId: 'handoff', workflow: pending.target };
    if (decision.workflow === LOG_ONLY_WORKFLOW) {
      const why = decision.bucket === undefined ? {} : { bucket: decision.bucket, ...(decision.reason === undefined ? {} : { reason: decision.reason }) };
      trail.push({ kind: 'logged', eventId: event.id, ruleId: decision.ruleId, ...why });
      log.info({ ruleId: decision.ruleId, kind: event.kind, ...why }, 'event logged; no workflow');
      continue;
    }
    trail.push({ kind: 'routed', eventId: event.id, ruleId: decision.ruleId, workflow: decision.workflow });

    const result = await deps.catalog.run(decision.workflow, event, { logger: deps.logger, hooks: deps.hooks, personas: deps.personas, events: deps.events, registry: deps.registry });
    results.push(result);
    trail.push({ kind: 'ran', eventId: event.id, workflow: decision.workflow, status: result.status });
    const visited = [...chain.visited, decision.workflow];

    const handoff = deps.handoffs?.[decision.workflow];
    if (!handoff) continue;
    const go = shouldHandOff(handoff, result);
    if (go === 'deferred') {
      trail.push({ kind: 'handoff_deferred', fromWorkflow: decision.workflow, toWorkflow: handoff.toWorkflow, reason: 'waiting for the gate to be confirmed' });
      continue;
    }
    if (!go) continue;

    const hopLimit = Math.min(chain.hopLimit, handoff.hopLimit);
    const hops = event.hops + 1;
    const refusal: HandoffRefusal | undefined = hops > hopLimit ? 'hop_limit' : visited.includes(handoff.toWorkflow) ? 'cycle' : undefined;
    if (refusal) {
      trail.push({ kind: 'handoff_refused', fromWorkflow: decision.workflow, toWorkflow: handoff.toWorkflow, reason: refusal, hops });
      log.warn({ fromWorkflow: decision.workflow, toWorkflow: handoff.toWorkflow, reason: refusal, hops, hopLimit }, 'hand-off refused');
      continue;
    }

    const shaped = deps.shapeHandoff?.[decision.workflow]?.(event, result, handoff) ?? {};
    const child: LabelledWorkEvent = {
      ...event,
      ...shaped,
      id: `${event.id}>${handoff.toWorkflow}`.slice(0, 200),
      kind: handoff.emitKind,
      source: event.source,
      receivedAt: now().toISOString(),
      fingerprint: `${event.fingerprint}>${handoff.toWorkflow}`.slice(0, 200),
      correlationId: event.correlationId,
      parentId: event.id,
      hops,
      raw: { handoffFrom: decision.workflow, parentId: event.id },
    };
    trail.push({ kind: 'handoff', fromWorkflow: decision.workflow, toWorkflow: handoff.toWorkflow, eventId: child.id, hops });
    log.info({ fromWorkflow: decision.workflow, toWorkflow: handoff.toWorkflow, hops }, 'hand-off');
    queue.push({ event: child, chain: { correlationId: chain.correlationId, hops, hopLimit, visited }, target: handoff.toWorkflow });
  }

  return { trail, results };
}
