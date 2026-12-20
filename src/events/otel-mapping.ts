import { redactPayload, redactText } from './redact';
import type { RunEventInput, RunEventType } from '../ports/run-event';

/**
 * The OpenTelemetry generative-AI conventions this mapping follows. Every `gen_ai.*` name below was read from the
 * model files at this commit; the conventions are still in `development`, so a later release can rename them.
 */
export const OTEL_GENAI_CONVENTIONS = {
  repository: 'open-telemetry/semantic-conventions-genai',
  commit: '2c35770e684f65ff2eb5f84328e7360cd824d8d3',
  commitDate: '2026-12-19',
  /** The newest release the repository's changelog names; the commit read is a little after it. */
  release: 'v0.1.0',
  /** `error.type` is defined by the general conventions. The pinned commit's `model/manifest.yaml` depends on v1.46.0 (the v0.1.0 release named v1.45.0). */
  generalConventions: 'semantic-conventions v1.46.0',
  readOn: '2026-12-20',
} as const;

export type SpecStability = 'development' | 'stable';

/** Attribute names taken from the conventions, with the stability the model files give them. */
export const SPEC_ATTRIBUTES = {
  'gen_ai.operation.name': 'development',
  'gen_ai.agent.name': 'development',
  'error.type': 'stable',
} as const satisfies Record<string, SpecStability>;

export type SpecAttributeName = keyof typeof SPEC_ATTRIBUTES;

/** Names the factory adds under its own prefix, because the conventions define nothing for a plain workflow step. */
export const FACTORY_ATTRIBUTES = [
  'factory.run.id',
  'factory.workflow.name',
  'factory.step.name',
  'factory.step.attempt',
  'factory.step.max_attempts',
  'factory.step.skipped',
  'factory.gate.id',
  'factory.run.outcome',
  /** Set by the exporter, not the mapping, on the step and run spans it ends when a gate pauses the run. */
  'factory.step.paused',
  'factory.run.paused',
] as const;

export type FactoryAttributeName = (typeof FACTORY_ATTRIBUTES)[number];

/** The only `gen_ai.operation.name` value used: the application defines the control flow, so the conventions call for `invoke_workflow`. */
export const OPERATION_INVOKE_WORKFLOW = 'invoke_workflow';

/** Prefix of every span name the factory invents for a step, since the conventions have no step span. */
export const STEP_SPAN_PREFIX = 'factory.step';

export const GATE_SPAN_EVENT_NAME = 'factory.gate.waiting';

export type OtelAttributeValue = string | number | boolean;

export type OtelAttributes = Partial<Record<SpecAttributeName | FactoryAttributeName, OtelAttributeValue>>;

export type OtelSignal =
  /** Open a span. The caller keeps it open until the matching `span.end`. */
  | 'span.start'
  /** Close the span named by `correlation`. */
  | 'span.end'
  /** Add a named event to the step span named by `correlation`, then end that span and its run span as paused: the engine sends nothing more for this run id. */
  | 'span.pause';

export interface OtelMapping {
  signal: OtelSignal;
  /** The span name for `span.start` and `span.end`, the event name for `span.event`. */
  name: string;
  /** Always internal: the factory runs the steps in its own process. */
  kind: 'internal';
  attributes: OtelAttributes;
  /** `error` when the span ended badly; unset otherwise, as the conventions ask. */
  status?: 'error';
  /** The span this belongs to: the run, plus the step for step spans. */
  correlation: { runId: string; step?: string };
  timestamp?: string;
}

interface Mapped {
  signal: OtelSignal;
  /** Which of the conventions' spans this stands for, or why it is a factory name. */
  basis: string;
}

interface Skipped {
  skip: string;
}

/** Every run event type is mapped or skipped on purpose; a test fails when a new type has neither. */
export const EVENT_MAPPING: Record<RunEventType, Mapped | Skipped> = {
  'run.started': { signal: 'span.start', basis: 'the in-process invoke-agent span, with operation invoke_workflow' },
  'run.finished': { signal: 'span.end', basis: 'ends the span run.started opened' },
  'step.started': { signal: 'span.start', basis: 'factory name: the conventions have no span for a plain workflow step' },
  'step.finished': { signal: 'span.end', basis: 'ends the span step.started opened' },
  'step.failed': { signal: 'span.end', basis: 'ends the step span with error.type' },
  'gate.waiting': { signal: 'span.pause', basis: 'factory name: a pause for a person is an event on the step span; the engine ends neither span, so the exporter ends both as paused' },
};

/** The `cause` values the workflow engine puts on step.failed; anything else is reported as `_OTHER`, the conventions' catch-all. */
const KNOWN_FAILURE_CAUSES = new Set(['cancelled', 'idle_timeout', 'blocked', 'failed']);

/** Longest workflow name, step name or gate id sent as an attribute; the engine's own names are at most 100 characters. */
export const MAX_NAME_LENGTH = 100;
/** Longest run id sent as an attribute, as the run id pattern allows. */
export const MAX_RUN_ID_LENGTH = 200;

/**
 * Masks secrets, then keeps only letters, digits and `. _ : - [ ]`, so a path or a sentence put in an id cannot be sent as it is. Any other character
 * becomes `_` and the result is cut to `max`. `[` and `]` stay so a masked value still reads `[redacted]`.
 */
export function identifier(value: string, max: number = MAX_NAME_LENGTH): string {
  return redactText(value).replace(/[^A-Za-z0-9._:\-[\]]/g, '_').slice(0, max);
}

/** Ids, names and counters are read from the payload one named field at a time; every other key is ignored, so prompts, diffs and file text cannot pass. */
function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? identifier(value) : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function withoutUndefined(attributes: OtelAttributes): OtelAttributes {
  return Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== undefined));
}

/** True when the event type is mapped to a span or span event (not skipped on purpose). */
export function isMapped(type: RunEventType): boolean {
  return 'signal' in EVENT_MAPPING[type];
}

/**
 * Turns one run event into the span action an exporter should take, or undefined when the type is skipped.
 * Pure: no clock, no network, no shared state. The payload is redacted first, then only named fields are read.
 */
export function mapRunEvent(event: RunEventInput): OtelMapping | undefined {
  const rule = EVENT_MAPPING[event.type];
  if (!('signal' in rule)) return undefined;
  const payload = redactPayload(event.payload);
  const workflow = identifier(event.workflow);
  const runId = identifier(event.runId, MAX_RUN_ID_LENGTH);
  const step = event.step === undefined ? undefined : identifier(event.step);
  const base = { kind: 'internal' as const, timestamp: event.timestamp };

  if (event.type === 'run.started' || event.type === 'run.finished') {
    const failed = event.type === 'run.finished' && event.outcome !== undefined && event.outcome !== 'succeeded';
    return {
      ...base,
      signal: rule.signal,
      name: `${OPERATION_INVOKE_WORKFLOW} ${workflow}`,
      attributes: withoutUndefined({
        'gen_ai.operation.name': OPERATION_INVOKE_WORKFLOW,
        'gen_ai.agent.name': workflow,
        'factory.run.id': runId,
        'factory.run.outcome': event.type === 'run.finished' ? event.outcome : undefined,
        'error.type': failed ? event.outcome : undefined,
      }),
      ...(failed ? { status: 'error' as const } : {}),
      correlation: { runId },
    };
  }

  const stepAttributes: OtelAttributes = {
    'factory.run.id': runId,
    'factory.workflow.name': workflow,
    'factory.step.name': step,
    'factory.step.attempt': count(payload.attempt),
    'factory.step.max_attempts': count(payload.maxAttempts),
  };
  const correlation = { runId, ...(step === undefined ? {} : { step }) };
  const name = `${STEP_SPAN_PREFIX} ${step ?? ''}`.trimEnd();

  if (event.type === 'gate.waiting') {
    return { ...base, signal: rule.signal, name: GATE_SPAN_EVENT_NAME, attributes: withoutUndefined({ ...stepAttributes, 'factory.gate.id': text(payload.gateId) }), correlation };
  }
  if (event.type === 'step.failed') {
    const cause = typeof payload.cause === 'string' && KNOWN_FAILURE_CAUSES.has(payload.cause) ? payload.cause : '_OTHER';
    return { ...base, signal: rule.signal, name, attributes: withoutUndefined({ ...stepAttributes, 'error.type': cause }), status: 'error', correlation };
  }
  return {
    ...base,
    signal: rule.signal,
    name,
    attributes: withoutUndefined({ ...stepAttributes, 'factory.step.skipped': event.type === 'step.finished' && payload.skipped === true ? true : undefined }),
    correlation,
  };
}
