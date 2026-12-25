import { z } from 'zod';
import { CHANGE_RISK_MODES } from '../change-risk/modes';
import { AGENT_RUNNERS, MODEL_PROVIDERS, protectedPathPrefix, SCAN_ADAPTER_IDS, SELF_IMPROVE_MODES, SOURCE_ADAPTER_IDS, VCS_PROVIDER_IDS } from '../config/env';
import { COST_LIMIT_PERIODS } from '../cost/limit-periods';
import { redactGateText } from '../gate/redact';
import { REVIEW_PANEL_PERSONA_IDS, REVIEWER_ADAPTER_IDS } from '../ports/reviewer';
import { parseSchedule } from '../scan/schedule';
import { SCORER_IDS } from '../scorers/scorers';
import { resourcePathProblem } from '../workflows/agent-resources';

/** The redactor is the repo's one secret detector: a value it would mask is refused, so secrets stay in the shell or `.env`. */
const notSecret = (value: string) => redactGateText(value) === value;
const SECRET_MESSAGE = 'looks like a secret or personal data; keep secrets in the shell or .env, never in the definition';

const text = (max: number) => z.string().trim().min(1).max(max).refine(notSecret, SECRET_MESSAGE);

/** Commands are joined with `;` and lists with `,` for the settings, so an item holding the separator would split. */
const command = text(1000).refine((value) => !value.includes(';') && !/[\r\n]/.test(value), 'must be one command with no ; or line break; list each command separately');
const commands = z.array(command).max(20);
const listItem = (max: number) => text(max).refine((value) => !value.includes(','), 'must not contain a comma');

const repositorySchema = z.strictObject({
  path: text(1000).optional(),
  verify: commands.min(1).optional(),
  prepare: commands.optional(),
  deliveryChecks: commands.optional(),
  baselineCheck: z.boolean().optional(),
  codeHost: z.enum(VCS_PROVIDER_IDS).optional(),
});

const intakeSchema = z.strictObject({
  sources: z.array(z.enum(SOURCE_ADAPTER_IDS)).min(1).optional(),
  ticketTemplateDir: text(1000).optional(),
  routingRulesPath: text(1000).optional(),
  dedupeWindowMinutes: z.number().int().positive().optional(),
});

const agentsSchema = z.strictObject({
  runner: z.enum(AGENT_RUNNERS).optional(),
  implementRunner: z.enum(AGENT_RUNNERS).optional(),
  repairRunner: z.enum(AGENT_RUNNERS).optional(),
  reviewRunner: z.enum(AGENT_RUNNERS).optional(),
  personasDir: text(1000).optional(),
  resources: z.array(listItem(500).refine((value) => resourcePathProblem(value) === undefined, 'must be a plain repo path, not hidden, not a secret file, and not outside the repo')).max(50).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

const reviewSchema = z.strictObject({
  adapter: z.enum(REVIEWER_ADAPTER_IDS).optional(),
  panel: z.array(z.enum(REVIEW_PANEL_PERSONA_IDS)).optional(),
});

/** Endpoints and model names only; keys stay in the shell or `.env`. */
const modelTierSchema = z.strictObject({
  provider: z.enum(MODEL_PROVIDERS).optional(),
  model: text(200).optional(),
  url: text(1000).pipe(z.url()).optional(),
});

const scansSchema = z.strictObject({
  enabled: z.boolean().optional(),
  adapters: z.array(z.enum(SCAN_ADAPTER_IDS)).optional(),
  schedule: text(500).refine((value) => parseSchedule(value).errors.length === 0, 'must look like testing=weekly,security=daily (kinds: testing, security, design, other; intervals: hourly, daily, weekly, monthly)').optional(),
  dryRun: z.boolean().optional(),
  maxTicketsPerRun: z.number().int().min(1).max(50).optional(),
});

const limitsSchema = z.strictObject({
  cost: z
    .strictObject({
      /** At least 0.01 with at most two decimals, so String() never gives the `1e-7` form COST_LIMIT refuses. */
      limit: z.number().min(0.01).max(1_000_000_000).refine((value) => Math.abs(value * 100 - Math.round(value * 100)) < 1e-9, 'must have at most two decimals, such as 25 or 12.50').optional(),
      period: z.enum(COST_LIMIT_PERIODS).optional(),
      pricingPath: text(1000).optional(),
    })
    .optional(),
  changeRisk: z.enum(CHANGE_RISK_MODES).optional(),
  protectedPaths: z.array(listItem(500).refine((value) => protectedPathPrefix(value) !== undefined, 'only "dir/**" or a plain path is supported')).max(100).optional(),
  gateExpiryHours: z.number().int().positive().optional(),
});

/** Run-level scorers (ADR 0138): which grade each finished run, the share of runs graded, and the pass mark. */
const scorersSchema = z.strictObject({
  enabled: z.array(z.enum(SCORER_IDS)).refine((ids) => new Set(ids).size === ids.length, 'must not list the same scorer twice').optional(),
  sampleRate: z.number().min(0).max(1).optional(),
  threshold: z.number().min(0).max(1).optional(),
});

/** Planner runs per ticket stay at 6 or fewer: attempts per round times rounds (ADR 0130, "Counting agent runs"). */
const MAX_PLANNER_RUNS = 6;

/** The optional plan stage of ticket-to-pr (ADR 0130). Defaults are applied in plan-section.ts, so the rule checks them too. */
const planSchema = z
  .strictObject({
    enabled: z.boolean().optional(),
    maxAttempts: z.number().int().min(1).max(3).optional(),
    maxRevisions: z.number().int().min(0).max(2).optional(),
    gate: z.strictObject({ expiryHours: z.number().int().min(1).max(168).optional() }).optional(),
  })
  .refine((plan) => (plan.maxAttempts ?? 1) * ((plan.maxRevisions ?? 1) + 1) <= MAX_PLANNER_RUNS, { message: `maxAttempts × (maxRevisions + 1) must be ${MAX_PLANNER_RUNS} or less, so one ticket makes at most ${MAX_PLANNER_RUNS} planner runs`, path: ['maxRevisions'] });

const workflowsSchema = z.strictObject({ ticketToPr: z.strictObject({ plan: planSchema.optional() }).optional() });

/** The name is printed by `validate`, so it also refuses the `sk-` key prefix and long unbroken runs the redactor lets through. */
const KEY_LIKE_NAME = /^sk-|[A-Za-z0-9]{32,}/;

export const DEFINITION_SCHEMA_VERSION = 1;

/** One versioned file for what the factory runs. Every field maps onto an existing setting (see to-settings.ts), except `workflows`, which the gateway reads into the ticket-to-pr runtime (plan-section.ts). */
export const factoryDefinitionSchema = z.strictObject({
  schemaVersion: z.literal(DEFINITION_SCHEMA_VERSION),
  name: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, 'must be a plain id: 1 to 100 letters, digits, dots, dashes or underscores').refine((value) => notSecret(value) && !KEY_LIKE_NAME.test(value), SECRET_MESSAGE),
  description: text(500).optional(),
  repository: repositorySchema.optional(),
  intake: intakeSchema.optional(),
  agents: agentsSchema.optional(),
  review: reviewSchema.optional(),
  models: z.strictObject({ low: modelTierSchema.optional(), high: modelTierSchema.optional() }).optional(),
  automations: z.strictObject({ scans: scansSchema.optional(), selfImprove: z.enum(SELF_IMPROVE_MODES).optional() }).optional(),
  limits: limitsSchema.optional(),
  scorers: scorersSchema.optional(),
  workflows: workflowsSchema.optional(),
});

export type FactoryDefinition = z.infer<typeof factoryDefinitionSchema>;
