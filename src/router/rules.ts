import fs from 'node:fs';
import { z } from 'zod';
import type { LabelledWorkEvent } from '../ports/source';
import type { RoutingRule } from '../ports/workflow';
import { SEVERITIES, WORK_EVENT_KINDS } from '../ports/work-event';

export const ROUTING_RULES_VERSION = 1;

/** Rules files are hand-written config; a bigger one is almost certainly the wrong file. */
export const MAX_RULES_FILE_BYTES = 64 * 1024;

/** The router never runs this name; it logs the event and stops. It is the built-in fallback. */
export const LOG_ONLY_WORKFLOW = 'log-only';

const NAME = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, 'must be 1 to 100 letters, digits, ".", "_" or "-"');

const matchSchema = z
  .strictObject({
    kinds: z.array(z.enum(WORK_EVENT_KINDS)).min(1).optional(),
    minSeverity: z.enum(SEVERITIES).optional(),
    sources: z.array(z.string().min(1).max(100)).min(1).optional(),
    environment: z.string().min(1).max(100).optional(),
    service: z.string().min(1).max(200).optional(),
    /** Every listed label must be on the event. */
    labels: z.array(z.string().min(1).max(50)).min(1).max(20).optional(),
  })
  .default({});

/** How urgent a matched event is, so a person reading the log sees why it went where it went. */
export const TRIAGE_BUCKETS = ['now', 'later', 'noise'] as const;
export type TriageBucket = (typeof TRIAGE_BUCKETS)[number];

const ruleSchema = z.strictObject({
  id: NAME,
  description: z.string().max(500).optional(),
  bucket: z.enum(TRIAGE_BUCKETS).optional(),
  /** A safety net for quiet rules: the Nth repeat of the same alert inside the dedupe window runs this workflow once. */
  escalate: z.strictObject({ after: z.number().int().min(2).max(1000), workflow: NAME }).optional(),
  match: matchSchema,
  workflow: NAME,
  default: z.boolean().optional(),
});

/** One rules file. JSON, like ticket templates, so no YAML parser joins the gateway (ADR 0022). */
export const routingRulesFileSchema = z
  .strictObject({
    version: z.literal(ROUTING_RULES_VERSION),
    rules: z.array(ruleSchema).min(1).max(200),
  })
  .superRefine((file, context) => {
    const seen = new Set<string>();
    file.rules.forEach((rule, index) => {
      if (seen.has(rule.id)) context.addIssue({ code: 'custom', path: ['rules', index, 'id'], message: `duplicate rule id ${rule.id}` });
      seen.add(rule.id);
      const isLast = index === file.rules.length - 1;
      if (rule.default && !isLast) context.addIssue({ code: 'custom', path: ['rules', index, 'default'], message: 'only the last rule may be the default' });
      if (rule.escalate && rule.workflow !== LOG_ONLY_WORKFLOW) context.addIssue({ code: 'custom', path: ['rules', index, 'escalate'], message: `escalate only applies to a ${LOG_ONLY_WORKFLOW} rule; other rules already run a workflow` });
      if (rule.escalate?.workflow === LOG_ONLY_WORKFLOW) context.addIssue({ code: 'custom', path: ['rules', index, 'escalate', 'workflow'], message: 'escalate must name a workflow that does something' });
      if (rule.default && Object.keys(rule.match).length > 0) context.addIssue({ code: 'custom', path: ['rules', index, 'match'], message: 'the default rule matches everything, so it must have an empty match' });
    });
    const last = file.rules[file.rules.length - 1];
    if (last && !last.default) context.addIssue({ code: 'custom', path: ['rules', file.rules.length - 1], message: 'the last rule must have "default": true so every event goes somewhere' });
  });

export type RouterRule = RoutingRule & { match: RoutingRule['match'] & { labels?: string[] }; description?: string; bucket?: TriageBucket; escalate?: Escalation };

export interface Escalation {
  after: number;
  workflow: string;
}

export interface RoutingRules {
  rules: RouterRule[];
}

/** Used when ROUTING_RULES_PATH is unset: tickets go to ticket-to-pr, everything else is logged and dropped. */
export const DEFAULT_ROUTING_RULES: RoutingRules = {
  rules: [
    { id: 'tickets', match: { kinds: ['ticket'] }, workflow: 'ticket-to-pr' },
    { id: 'fallback', match: {}, workflow: LOG_ONLY_WORKFLOW, default: true },
  ],
};

export class RoutingRulesError extends Error {
  constructor(
    readonly file: string,
    readonly issues: string[],
  ) {
    super(`routing rules in ${file} are invalid:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'RoutingRulesError';
  }
}

/** `knownWorkflows` turns a typo in a workflow name into a startup error instead of a silent no-op at run time. */
export function parseRoutingRules(text: string, file: string, knownWorkflows?: readonly string[]): RoutingRules {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new RoutingRulesError(file, [`not valid JSON: ${error instanceof Error ? error.message : 'parse error'}`]);
  }
  const parsed = routingRulesFileSchema.safeParse(json);
  if (!parsed.success) throw new RoutingRulesError(file, parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`));
  const rules: RouterRule[] = parsed.data.rules;
  if (knownWorkflows) {
    const known = new Set([...knownWorkflows, LOG_ONLY_WORKFLOW]);
    const unknown = rules.flatMap((rule, index) => [
      ...(known.has(rule.workflow) ? [] : [`rules.${index}.workflow: no workflow named ${rule.workflow}; known: ${[...known].join(', ')}`]),
      ...(rule.escalate === undefined || known.has(rule.escalate.workflow) ? [] : [`rules.${index}.escalate.workflow: no workflow named ${rule.escalate.workflow}; known: ${[...known].join(', ')}`]),
    ]);
    if (unknown.length > 0) throw new RoutingRulesError(file, unknown);
  }
  return { rules };
}

export function loadRoutingRules(file: string, knownWorkflows?: readonly string[]): RoutingRules {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    throw new RoutingRulesError(file, ['file not found']);
  }
  if (!stat.isFile()) throw new RoutingRulesError(file, ['not a regular file (links and folders are refused)']);
  if (stat.size > MAX_RULES_FILE_BYTES) throw new RoutingRulesError(file, [`file is ${stat.size} bytes; the limit is ${MAX_RULES_FILE_BYTES}`]);
  return parseRoutingRules(fs.readFileSync(file, 'utf8'), file, knownWorkflows);
}

function matches(rule: RouterRule, event: LabelledWorkEvent): boolean {
  const { match } = rule;
  if (match.kinds && !match.kinds.includes(event.kind)) return false;
  if (match.sources && !match.sources.includes(event.source)) return false;
  if (match.environment !== undefined && match.environment !== event.environment) return false;
  if (match.service !== undefined && match.service !== event.service) return false;
  if (match.labels && !match.labels.every((label) => (event.labels ?? []).includes(label))) return false;
  if (match.minSeverity === undefined) return true;
  if (event.severity === undefined) return false;
  return SEVERITIES.indexOf(event.severity) >= SEVERITIES.indexOf(match.minSeverity);
}

export interface RouteDecision {
  ruleId: string;
  workflow: string;
  /** Only when the rule names one. */
  bucket?: TriageBucket;
  /** The rule's description, logged as the reason. */
  reason?: string;
  escalate?: Escalation;
}

/** First match wins. The schema guarantees a closing default, so this always returns a decision. */
export function route(rules: RoutingRules, event: LabelledWorkEvent): RouteDecision {
  const rule = rules.rules.find((candidate) => candidate.default === true || matches(candidate, event)) as RouterRule;
  return { ruleId: rule.id, workflow: rule.workflow, ...(rule.bucket === undefined ? {} : { bucket: rule.bucket }), ...(rule.description === undefined ? {} : { reason: rule.description }), ...(rule.escalate === undefined ? {} : { escalate: rule.escalate }) };
}
