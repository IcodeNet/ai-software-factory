import { resourcePathProblem } from '../workflows/agent-resources';
import path from 'node:path';
import { parseSchedule } from '../scan/schedule';
import { z } from 'zod';
import { parseOtlpHeaders } from '../events/otel-headers';
import { CHANGE_RISK_MODES } from '../change-risk/modes';
import { COST_LIMIT_PERIODS } from '../cost/limit-periods';
import { MAX_REASKS } from '../ports/reviewer';
import { REVIEW_PANEL_PERSONA_IDS, REVIEWER_ADAPTER_IDS } from '../ports/reviewer';
import { SCORER_IDS } from '../scorers/scorers';

/**
 * The folder this code runs from, two levels above `src/config` and `dist/config`. It is the default working repository,
 * so out of the box the factory improves itself. A deployment that works on another repository sets REPO_PATH.
 */
export const FACTORY_CHECKOUT_PATH = path.resolve(__dirname, '..', '..');

/** How long one agent run may take, in milliseconds, when AGENT_TIMEOUT_MS is not set. */
export const DEFAULT_AGENT_TIMEOUT_MS = 900_000;

/** Blank or the literal "none" both mean unset; Key Vault cannot hold an empty secret, so "none" is the placeholder. */
const optionalSecret = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === '' || value === 'none' ? undefined : value));

const optionalText = z
  .string()
  .trim()
  .optional()
  .transform((value) => (value === '' ? undefined : value));

const optionalUrl = optionalText.pipe(z.url().optional());

const positiveInt = (fallback: number) => z.coerce.number().int().positive().default(fallback);
const probability = (fallback: number) => z.coerce.number().min(0).max(1).default(fallback);

const csv = (fallback: string) =>
  z
    .string()
    .default(fallback)
    .transform((value) =>
      value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    );

export const DECISION_PROVIDERS = ['keyword', 'local-model', 'jev', 'microsoft-decision'] as const;
export const MODEL_PROVIDERS = ['openai-compatible', 'ollama', 'litellm', 'anthropic', 'fake'] as const;
export const AGENT_RUNNER_ROLES = ['implement', 'repair', 'review'] as const;
export const AGENT_RUNNERS = ['codex', 'claude-code', 'scion', 'hermes', 'scripted'] as const;
export const VCS_PROVIDER_IDS = ['none', 'github', 'azure_devops'] as const;

const tierSchema = (tier: 'LOW' | 'HIGH', defaultModel: string) => ({
  [`MODEL_${tier}_PROVIDER`]: z.enum(MODEL_PROVIDERS).default('ollama'),
  [`MODEL_${tier}_URL`]: optionalUrl,
  [`MODEL_${tier}_API_KEY`]: optionalSecret,
  [`MODEL_${tier}_MODEL`]: z.string().min(1).default(defaultModel),
  [`MODEL_${tier}_TIMEOUT_MS`]: positiveInt(120_000),
  [`MODEL_CHAIN_${tier}`]: csv(''),
});

export const OWNER_RESOLVER_IDS = ['codeowners', 'git-blame', 'static'] as const;

/** Human gates, retrieval, owner lookup and the defect-responder workflow. Kept apart so other helpers can add blocks beside it. */
const defectResponderSchema = {
  /** Unset keeps the gate review routes unmounted, so nothing can be approved over HTTP. */
  GATE_APPROVE_TOKEN: optionalSecret.pipe(z.string().min(16, 'must be at least 16 characters long').optional()),
  GATE_EXPIRY_HOURS: positiveInt(72),
  /** Unset means only lessons are searched. */
  RETRIEVAL_DOCS_DIR: optionalText,
  /** Comma-separated repo files put in front of the first agent run, such as `AGENTS.md,docs/glossary.md`. Blank sends none. */
  AGENT_RESOURCES: z.string().default('').transform((value) => value.split(',').map((part) => part.trim()).filter((part) => part !== '')).pipe(z.array(z.string().refine((part) => resourcePathProblem(part) === undefined, { message: 'each entry must be a plain repo path, not hidden, not a secret file, and not outside the repo' }))),
  OWNER_RESOLVERS: csv('codeowners,git-blame').pipe(z.array(z.enum(OWNER_RESOLVER_IDS))),
  /** JSON file for the `static` owner resolver; without it that resolver is skipped. */
  OWNER_STATIC_MAP: optionalText,
  DEFECT_FIX_CONFIDENCE: probability(0.8),
};

/** Adapter ids for the pluggable edges. Each vendor id has an adapter under src/adapters that cites its docs. */
export const SOURCE_ADAPTER_IDS = ['generic-json', 'file', 'github-issues', 'sentry', 'incident-io', 'slack', 'teams', 'jira', 'azure-devops-boards'] as const;
export const TICKET_ADAPTER_IDS = ['file', 'stdout', 'github-issues', 'jira', 'azure-devops-boards'] as const;
/** Hosted ticket adapters that need TICKET_TOKEN; the last two also need the tracker's address and can only comment so far. */
const TOKEN_TICKET_ADAPTERS: readonly string[] = ['github-issues', 'jira', 'azure-devops-boards'];
const ADDRESS_TICKET_ADAPTERS: readonly string[] = ['jira', 'azure-devops-boards'];
export const NOTIFY_ADAPTER_IDS = ['file', 'stdout'] as const;

const sourceSecretsSchema = z.partialRecord(z.enum(SOURCE_ADAPTER_IDS), z.string().min(16, 'must be at least 16 characters long'));

/** Blank means none. The value is JSON, so a parse error names the variable and never echoes the secrets inside. */
const sourceSecrets = optionalSecret.transform((value, context) => {
  if (value === undefined) return {};
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    context.addIssue({ code: 'custom', message: 'must be a JSON object such as {"generic-json":"<secret>"}' });
    return z.NEVER;
  }
  const result = sourceSecretsSchema.safeParse(json);
  if (!result.success) {
    context.addIssue({ code: 'custom', message: `invalid entries: ${result.error.issues.map((issue) => issue.path.join('.') || '(root)').join(', ')}` });
    return z.NEVER;
  }
  return result.data;
});

/** Sources, routing, chaining dedupe, tickets and notices. Kept apart so other helpers can add blocks beside it. */
const edgesSchema = {
  /** Unset means the built-in rules: tickets go to ticket-to-pr, everything else is logged. */
  ROUTING_RULES_PATH: optionalText,
  SOURCE_ADAPTERS: csv('generic-json').pipe(z.array(z.enum(SOURCE_ADAPTER_IDS))),
  /** Per-source webhook secrets as JSON; a source with no entry uses WEBHOOK_SECRET. */
  SOURCE_SECRETS: sourceSecrets,
  SOURCE_DROP_DIR: z.string().min(1).default('./data/inbox'),
  /** Allow-list of drop-folder projects the `file` source may read. */
  SOURCE_PROJECTS: csv('default').pipe(z.array(z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, 'must be plain folder names'))),
  DEDUPE_WINDOW_MINUTES: positiveInt(30),
  TICKET_ADAPTER: z.enum(TICKET_ADAPTER_IDS).default('file'),
  TICKET_DIR: z.string().min(1).default('./data/tickets'),
  TICKET_TOKEN: optionalSecret,
  /** The tracker's own address for an adapter that needs one (a site, or an organisation). Must be https, because write-back only comments on links under it. */
  TICKET_URL: optionalUrl.refine((value) => value === undefined || value.startsWith('https://'), { message: 'must start with https://' }),
  /** Sent with TICKET_TOKEN as basic auth where the tracker wants an account name with its token; unset sends the token alone. */
  TICKET_USER: optionalText,
  /** `on` posts each ticket's result as one comment on the ticket it came from, through TICKET_ADAPTER. */
  TICKET_WRITE_BACK: z.enum(['off', 'on']).default('off'),
  /** Bot token for posting a chat ticket's result in its thread; only read when TICKET_WRITE_BACK is on and a chat source is listed. */
  CHAT_REPLY_TOKEN: optionalSecret,
  /** Workspace (team) ids whose chat messages may start work; required when the slack source is listed. */
  CHAT_ALLOWED_WORKSPACES: csv('').pipe(z.array(z.string().regex(/^[TE][A-Z0-9]{2,30}$/, 'each entry must be a workspace id such as T0ACME001'))),
  /** Tenant (organisation) ids whose chat messages may start work; required when the teams source is listed. */
  CHAT_ALLOWED_TENANTS: csv('').pipe(z.array(z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, 'each entry must be a tenant id such as a1b2c3d4-0000-4000-8000-000000000001'))),
  NOTIFY_ADAPTER: z.enum(NOTIFY_ADAPTER_IDS).default('file'),
  NOTIFY_DIR: z.string().min(1).default('./data/notices'),
  /** Defect notices only when the diagnosis is confident enough to act on (DEFECT_FIX_CONFIDENCE). */
  NOTIFY_QUIET: z.stringbool().default(false),
  /** Diagnoses asked for per defect (1 to 5); each costs one model call. */
  DEFECT_HYPOTHESES: z.coerce.number().int().min(1).max(5).default(1),
};

/** The risk-capture workflow. Kept apart so other helpers can add blocks beside it. */
const riskCaptureSchema = {
  /** JSON risk taxonomy; unset keeps the workflow off. */
  RISK_TAXONOMY_PATH: optionalText,
  /** Projects a risk scan may read. Empty allows none. */
  RISK_PROJECTS: csv('').pipe(z.array(z.string().regex(/^[A-Za-z0-9._-]{1,100}$/, 'must be plain project names'))),
  /** Stored signals older than this are purged at startup and every JOB_LEDGER_PURGE_HOURS. */
  RISK_RETENTION_DAYS: positiveInt(30),
  /** Scored signals below this likelihood * impact product are not drafted; unclear scores always are. */
  RISK_MIN_SCORE: positiveInt(1),
  /** The ticket template the drafts follow. Required when RISK_TAXONOMY_PATH is set. */
  RISK_TICKET_TEMPLATE: optionalText,
  /** Tracker project key new risk tickets are filed under. */
  RISK_TICKET_PROJECT: z.string().min(1).max(100).default('RISK'),
  /** Tracker work-item type for new risk tickets. */
  RISK_TICKET_TYPE: z.string().min(1).max(100).default('Risk'),
};

export const BUILT_IN_HOOK_IDS = ['protected-paths'] as const;

/** Re-exported so the config and the port share one list. */
export { REVIEW_PANEL_PERSONA_IDS, REVIEWER_ADAPTER_IDS };

/**
 * The protected-paths hook matches by path prefix, so a glob is accepted only when it maps onto one: `infra/**`
 * becomes `infra/`, and a plain path is its own prefix. Anything else returns undefined and fails config.
 */
export function protectedPathPrefix(glob: string): string | undefined {
  const hasWildcard = /[*?[\]{}!]/.test(glob);
  if (!hasWildcard) return glob;
  const dirGlob = /^([^*?[\]{}!]+\/)\*\*$/.exec(glob);
  return dirGlob?.[1];
}

/** Persona enforcement and built-in pipeline hooks. Kept apart so other helpers can add blocks beside it. */
const personasHooksSchema = {
  /** Unset means personas are not enforced; `.env.example` points it at the shipped `./personas`. */
  PERSONAS_DIR: optionalText,
  /** Project overrides that may only narrow the defaults; ignored unless PERSONAS_DIR is set. */
  PERSONAS_PROJECT_DIR: optionalText,
  HOOKS_ENABLED: csv('').pipe(z.array(z.enum(BUILT_IN_HOOK_IDS))),
  /** Globs the protected-paths hook blocks a pull request on, for example `infra/**`. */
  HOOK_PROTECTED_PATHS: csv(''),
  /** Where the patch of a persona-refused run is saved. It is a local folder and is never pushed. */
  REFUSED_WORK_DIR: z.string().min(1).default('./data/refused-work'),
  /** A directory of PR body templates, one `.md` file per template (e.g. a company's own format). Unset means the one built-in body. */
  PR_TEMPLATES_DIR: optionalText,
  /** File name (without `.md`) of the active template in PR_TEMPLATES_DIR. Needs PR_TEMPLATES_DIR. */
  PR_TEMPLATE: optionalText,
};

/** Provider circuit breaker and per-run cost tracking. Kept apart so other helpers can add blocks beside it. */
const resilienceCostSchema = {
  /** Consecutive failures that open a provider's circuit. 0 keeps the breaker off. */
  CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(0).default(0),
  /** How long an open circuit skips its provider before one probe call is let through. */
  CIRCUIT_COOLDOWN_SECONDS: positiveInt(60),
  /** JSON price list for model calls; defaults to the shipped sample so Cost works out of the box (prices are invented until a real file is set). Set to "none" to turn cost tracking off. */
  COST_PRICING_PATH: optionalText.transform((value) => (value === 'none' ? undefined : value ?? path.join(FACTORY_CHECKOUT_PATH, 'examples', 'cost', 'pricing.example.json'))),
  /** Unset is no limit. An amount in the price list's currency; once spent in the period, no new agent run starts. */
  COST_LIMIT: optionalText.pipe(z.string().regex(/^\d+(\.\d+)?$/, 'must be a plain amount such as 25 or 12.50').transform(Number).pipe(z.number().positive('must be more than 0')).optional()),
  COST_LIMIT_PERIOD: z.enum(COST_LIMIT_PERIODS).default('month'),
};

/** Job ledger, delivery-id dedupe, webhook rate limit and age check. Each is off when unset. Kept apart so other helpers can add blocks beside it. */
const intakeDurabilitySchema = {
  /** `true` writes each accepted job to SQLite before the 202 and re-queues unfinished ones at startup. */
  JOB_LEDGER_ENABLED: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? true),
  /** Finished ledger rows older than this are purged at startup and on the purge timer; unfinished rows are never purged. */
  JOB_LEDGER_RETENTION_DAYS: positiveInt(30),
  /** Hours between purges of the ledger, run events, expired delivery ids and risk signals while the gateway runs; 0 purges at startup only. Capped at a week. */
  JOB_LEDGER_PURGE_HOURS: z.coerce.number().int().min(0).max(168).default(6),
  /** How long a sender's delivery id is remembered. 0 turns delivery-id dedupe off. */
  DELIVERY_ID_TTL_MINUTES: z.coerce.number().int().min(0).default(0),
  /** Webhook requests per minute per source. 0 turns the limit off. */
  WEBHOOK_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(0),
  /** Refuse deliveries whose signed send time is older than this. 0 turns the check off. */
  WEBHOOK_MAX_AGE_SECONDS: z.coerce.number().int().min(0).default(0),
};

export const SCAN_ADAPTER_IDS = ['command', 'stryker', 'agent'] as const;
export const SELF_IMPROVE_MODES = ['draft', 'auto'] as const;
const FINDING_FLOORS = ['low', 'medium', 'high'] as const;

/** Whether the AEEP single-writer gateway may open pull requests. Off unless a person turns it on (ADR 0139), and it stays off until the required gateway check and the ruleset exist. */
const aeepSchema = {
  AEEP_PR_GATEWAY_ENABLED: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? false),
  /** The numeric id of the gateway bot account, passed once to the observer, the repair policy and the repair adapter. Needed only when the switch is on; empty means not set, and the composition then registers nothing. */
  AEEP_GATEWAY_AUTHOR_ID: optionalText.pipe(z.string().regex(/^[1-9][0-9]{0,14}$/, 'must be a whole number, the numeric id of the bot account').transform(Number).optional()),
  /** The shared token an operator presents to clear an AEEP reassignment hold (issue #105). Unset means the recovery route answers nothing, so no hold can be cleared by a person.
   * It travels as `Authorization: Bearer <token>`, which the route reads only up to 1024 characters and as one run of non-space characters, so it may hold no whitespace and at most 1017 characters. */
  AEEP_OPERATOR_TOKEN: optionalSecret.pipe(z.string().min(16, 'must be at least 16 characters long').max(1017, 'must be at most 1017 characters long, so the bearer header fits in 1024')
    .regex(/^\S+$/, 'must not contain spaces or other whitespace, which a bearer header cannot carry').optional()),
};

/**
 * Sending run events as traces to an OpenTelemetry collector (ADR 0141). Off unless OTEL_EXPORT_ENABLED is the lower-case word
 * `true` and the endpoint is set. Unlike the other switches this one is not read with `z.stringbool()`: `1`, `yes`, `on` and `TRUE`
 * are rejected at startup rather than turning network export on. Unset, blank and `false` are off. The endpoint is a base address:
 * `v1/traces` is added to it, so it must hold no query or fragment. The headers can hold a key, so they are a secret and are never
 * printed or logged.
 */
const otelExportSchema = {
  OTEL_EXPORT_ENABLED: optionalText.pipe(z.enum(['true', 'false'], { error: 'must be true or false (only the lower-case word true turns export on)' }).optional()).transform((value) => value === 'true'),
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalUrl
    .refine((value) => value === undefined || /^https?:\/\//.test(value), { message: 'must start with http:// or https://' })
    .refine((value) => value === undefined || !URL.canParse(value) || (new URL(value).username === '' && new URL(value).password === ''), { message: 'must not contain a user name or password; use OTEL_EXPORTER_OTLP_HEADERS' })
    .refine((value) => value === undefined || !/[?#]/.test(value), { message: 'must not contain a query or fragment; v1/traces is added to the path' }),
  OTEL_EXPORTER_OTLP_HEADERS: optionalSecret.refine((value) => parseOtlpHeaders(value) !== undefined, { message: 'must be name=value pairs separated by commas, and each decoded value must be plain text a web request can carry' }),
  /** Milliseconds one export request may take before it is abandoned and its spans dropped. */
  OTEL_EXPORTER_OTLP_TIMEOUT: z.coerce.number().int().min(100).max(60_000).default(10_000),
};

/** Scheduled gap scans. Off unless SCAN_ENABLED is true; a first run only drafts tickets (SCAN_DRY_RUN) until a person turns that off. */
const scanSchema = {
  SCAN_ENABLED: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? false),
  /** Which scanners exist, by id. `command` runs SCAN_COMMAND. */
  SCAN_ADAPTERS: csv('').pipe(z.array(z.enum(SCAN_ADAPTER_IDS))),
  /** The program a `command` scanner runs in the repository, with its arguments (it must print one JSON finding per line). Also the Stryker run command; blank means `npx stryker run`. */
  SCAN_COMMAND: optionalText,
  /** What the `command` scanner looks for: testing, security, design or other. */
  SCAN_COMMAND_DIMENSION: z.enum(['testing', 'security', 'design', 'other']).default('testing'),
  /** `testing=weekly,security=daily`. Intervals: hourly, daily, weekly, monthly. */
  SCAN_SCHEDULE: optionalText.refine((value) => value === undefined || parseSchedule(value).errors.length === 0, {
    message: 'must look like testing=weekly,security=daily (kinds: testing, security, design, other; intervals: hourly, daily, weekly, monthly)',
  }),
  SCAN_DRY_RUN: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? true),
  SCAN_MAX_TICKETS_PER_RUN: z.coerce.number().int().min(1).max(50).default(3),
  SCAN_MIN_SEVERITY: z.enum(FINDING_FLOORS).default('low'),
  SCAN_TIMEOUT_MS: positiveInt(1_800_000),
  SCAN_TICKET_PROJECT: optionalText,
  SCAN_TICKET_TYPE: z.string().min(1).default('Task'),
  /** draft: suggestions become ticket drafts a person sends on. auto: each new suggestion goes into the factory's own queue and becomes a pull request (never merged). */
  SELF_IMPROVE_MODE: z.enum(SELF_IMPROVE_MODES).default('draft'),
};

/** What the improvement report may change besides the factory.json rule table: persona lesson lines and workflow fields (ADR 0147). */
export const IMPROVE_PROPOSE_TARGET_IDS = ['personas', 'workflows'] as const;

/** The improvement report (`improve propose`) on a gateway timer (ADR 0135, Amendment 1). Off unless the hours are above 0. */
const improveTimerSchema = {
  /** Hours between runs of the report inside the gateway; 0 is off. Capped at a week. */
  IMPROVE_PROPOSE_HOURS: z.coerce.number().int().min(0).max(168).default(0),
  /** `true` opens the pull request, as `--open-pr` does; otherwise a proposal only sends a notice. */
  IMPROVE_PROPOSE_OPEN_PR: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? false),
  /** Most runs with no known cause (UNCLASSIFIED) one report sends to the model, one call each; 0 is off (ADR 0135, Amendment 3: part 2b). */
  IMPROVE_CLASSIFY_MAX_RUNS: z.coerce.number().int().min(0).max(50).default(0),
  /** `true` lets the model's labels count towards a proposed change for a code with a rule, so a pull request may follow (ADR 0135, Amendment 4). */
  IMPROVE_CLASSIFY_OPEN_PR: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? false),
  /** Extra targets the report may propose changes to, beyond the factory.json rule table; empty is today's behaviour. Read by nothing yet (ADR 0147, build step 1). */
  IMPROVE_PROPOSE_TARGETS: csv('').pipe(z.array(z.enum(IMPROVE_PROPOSE_TARGET_IDS))),
};

/** Agent idle limit and the heal loop's no-progress stop. Kept apart so other helpers can add blocks beside it. */
const agentRunSafetySchema = {
  /** Abandon the implement or verify step after this long with no agent output or finished call. 0 is off. */
  AGENT_IDLE_TIMEOUT_MS: z.coerce.number().int().min(0).default(0),
  /** `true` stops healing when two verify failures in a row have the same fingerprint, and quarantines. */
  HEAL_STOP_ON_NO_PROGRESS: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? false),
};

/** Who reviews a change that passed verification. */
const reviewSchema = {
  /** `decision-score` keeps the score-based gate. `persona-agent` runs the panel as read-only agents that return findings. */
  REVIEWER_ADAPTER: z.enum(REVIEWER_ADAPTER_IDS).default('decision-score'),
  /** Reviewer personas for `persona-agent`, comma-separated; all must approve. Blank means just `reviewer`. */
  REVIEW_PANEL: csv('').pipe(z.array(z.enum(REVIEW_PANEL_PERSONA_IDS))),
  /** How many times a reviewer with a malformed answer is asked again. 0 asks once. */
  REVIEW_MAX_REASKS: z.coerce.number().int().min(0).max(MAX_REASKS).default(0),
};

/** What to do with the measured size and risk of a finished change. */
const changeRiskSchema = {
  /** `off` measures nothing. `note` adds the result to the PR body and the run event. `hold` also keeps a high-risk change on a branch for a person instead of opening the PR. */
  CHANGE_RISK_MODE: z.enum(CHANGE_RISK_MODES).default('off'),
};

/** Run-level scorers (ADR 0138): empty is off. Each grades a finished run from its run events. */
const scorersSchema = {
  SCORERS_ENABLED: csv('').pipe(z.array(z.enum(SCORER_IDS))),
  SCORERS_SAMPLE_RATE: probability(1),
  SCORERS_THRESHOLD: probability(0.5),
};

/** Commands that make a fresh worktree ready before the agent starts, such as installing dependencies. */
const prepareSchema = {
  /** Same `;` format as VERIFY_COMMANDS. Blank means no prepare step. */
  PREPARE_COMMANDS: z.string().default(''),
  PREPARE_TIMEOUT_MS: positiveInt(900_000),
  BASELINE_CHECK: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? true),
  /** Same `;` format as VERIFY_COMMANDS. Run after the commit and before the push; blank means no delivery check. */
  DELIVERY_CHECK_COMMANDS: z.string().default(''),
  DELIVERY_CHECK_TIMEOUT_MS: positiveInt(300_000),
};

/** Which runner does each kind of agent run. A role left out uses AGENT_RUNNER. */
const agentRolesSchema = {
  AGENT_RUNNER_IMPLEMENT: z.enum(AGENT_RUNNERS).optional().or(z.literal('').transform(() => undefined)),
  AGENT_REUSE_SESSION: optionalText.pipe(z.stringbool().optional()).transform((value) => value ?? false),
  AGENT_RUNNER_REPAIR: z.enum(AGENT_RUNNERS).optional().or(z.literal('').transform(() => undefined)),
  AGENT_RUNNER_REVIEW: z.enum(AGENT_RUNNERS).optional().or(z.literal('').transform(() => undefined)),
};

const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  REQUEST_BODY_LIMIT: z
    .string()
    .regex(/^\d+(b|kb|mb)$/i, 'must look like 256kb or 1mb')
    .default('256kb'),
  SHUTDOWN_TIMEOUT_MS: positiveInt(25_000),
  /** A factory.json read at startup as the lowest settings layer (ADR 0126); `src/definition/apply.ts` merges it before this schema runs. */
  FACTORY_DEFINITION: optionalText,
  WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters long'),

  DECISION_PROVIDER: z.enum(DECISION_PROVIDERS).default('keyword'),
  DECISION_CHAIN: csv(''),
  DECISION_URL: optionalUrl,
  DECISION_API_KEY: optionalSecret,
  DECISION_MODEL: optionalText,
  DECISION_AUTH: z.enum(['bearer', 'api-key']).default('bearer'),
  DECISION_PRESET: z.enum(['foundry', 'openrouter']).default('foundry'),
  DECISION_TIMEOUT_MS: positiveInt(10_000),
  DECISION_NEEDS_CODE_THRESHOLD: probability(0.65),
  DECISION_REVIEW_THRESHOLD: probability(0.85),
  DECISION_FLAW_THRESHOLD: probability(0.15),
  DECISION_MIN_CONFIDENCE: probability(0.5),

  ...tierSchema('LOW', 'qwen2.5-coder:1.5b-instruct'),
  ...tierSchema('HIGH', 'qwen2.5-coder:7b-instruct'),

  AGENT_RUNNER: z.enum(AGENT_RUNNERS).default('codex'),
  AGENT_RUNNER_BIN: optionalText,
  AGENT_RUNNER_SCRIPT_DIR: optionalText,
  AGENT_HUB_URL: optionalUrl,
  AGENT_TIMEOUT_MS: positiveInt(DEFAULT_AGENT_TIMEOUT_MS),

  SQLITE_DB_PATH: z.string().min(1).default('./data/factory-memory.db'),
  SQLITE_JOURNAL_MODE: z.enum(['WAL', 'DELETE']).default('WAL'),

  /** Unset keeps the gateway running even when idle. Set to let a host (e.g. Container Apps' KEDA azure-queue rule) scale it to zero between tickets without losing in-flight work; see docs/decisions/0100-running-cost.md. */
  SCALE_QUEUE_ACCOUNT: z.string().optional(),
  SCALE_QUEUE_NAME: z.string().min(1).default('factory-scale-signal'),

  /** Off by default: a second agent run per ticket, seeing only the ticket text, costs real money and time. See docs/decisions for option B (warn, never block). */
  INDEPENDENT_TESTS: z.coerce.boolean().default(false),
  INDEPENDENT_TESTS_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  REPO_PATH: z
    .string()
    .trim()
    .optional()
    .transform((value) => (value === undefined || value === '' ? FACTORY_CHECKOUT_PATH : value)),
  REPO_URL: optionalText,
  BASE_BRANCH: z
    .string()
    .regex(/^[A-Za-z0-9._/][A-Za-z0-9._/-]*$/, 'must be a plain branch name that does not start with a dash')
    .refine((name) => !name.includes('..'), 'must not contain ..')
    .default('main'),
  VERIFY_COMMANDS: z.string().min(1).default('npm run --if-present lint;npm test;npm run build'),
  VERIFY_TIMEOUT_MS: positiveInt(600_000),
  MAX_ATTEMPTS: z.coerce.number().int().min(1).max(3).default(3),
  /** Not GIT_AUTHOR_*: git reads those names itself, so the factory's own setting would leak into every git call. */
  COMMIT_AUTHOR_NAME: z
    .string()
    .trim()
    .min(1, 'must not be empty')
    .max(100)
    .refine((name) => ![...name].some((char) => char < ' ' || char === '<' || char === '>'), 'must be plain text with no control characters and no < or >')
    .default('AI Software Factory'),
  COMMIT_AUTHOR_EMAIL: z
    .string()
    .trim()
    .max(254)
    .regex(/^[^\s@<>]+@[^\s@<>]+$/, 'must look like name@example.com')
    .default('factory@users.noreply.local'),

  VCS_PROVIDER: z.enum(VCS_PROVIDER_IDS).default('github'),
  VCS_TOKEN: optionalSecret,
  VCS_ORG_URL: optionalUrl,
  VCS_PROJECT: optionalText,
  VCS_REPOSITORY: optionalText,

  /** Unset keeps the read-only event routes unmounted. */
  EVENTS_READ_TOKEN: optionalSecret.pipe(z.string().min(16, 'must be at least 16 characters long').optional()),
  /** Run events older than this are purged at startup and every JOB_LEDGER_PURGE_HOURS. */
  EVENTS_RETENTION_DAYS: positiveInt(30),
  /** Tool calls `factory mcp` answers: a burst of up to this many, then this many a minute on average, all tools together; blank means 60; over it a tool returns an error that says when to retry. */
  MCP_TOOL_CALLS_PER_MINUTE: z.preprocess((value) => (typeof value === 'string' && value.trim() === '' ? undefined : value), positiveInt(60)),
  /** Unset means work items are not checked against ticket templates. */
  TICKET_TEMPLATE_DIR: optionalText,

  ...defectResponderSchema,
  ...otelExportSchema,
  ...edgesSchema,
  ...riskCaptureSchema,
  ...personasHooksSchema,
  ...intakeDurabilitySchema,
  ...agentRunSafetySchema,
  ...scanSchema,
  ...improveTimerSchema,
  ...aeepSchema,
  ...reviewSchema,
  ...changeRiskSchema,
  ...scorersSchema,
  ...prepareSchema,
  ...agentRolesSchema,
  ...resilienceCostSchema,
});

/** zod cannot infer computed tier keys, so the tier block is typed by hand. */
interface TierConfig {
  provider: (typeof MODEL_PROVIDERS)[number];
  url?: string;
  apiKey?: string;
  model: string;
  timeoutMs: number;
  chain: string[];
}

type Parsed = z.infer<typeof configSchema>;

export type Config = Parsed & {
  models: Record<'low' | 'high', TierConfig>;
  /** Why scans were turned off at load: an optional feature set up halfway must not stop the gateway. Empty when scans are fine or off. */
  scansDisabled: string[];
};

export class ConfigError extends Error {
  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

const tierShape = z.object({
  provider: z.enum(MODEL_PROVIDERS),
  url: z.string().optional(),
  apiKey: z.string().optional(),
  model: z.string(),
  timeoutMs: z.number(),
  chain: z.array(z.string()),
});

function tierOf(parsed: Record<string, unknown>, tier: 'LOW' | 'HIGH'): TierConfig {
  return tierShape.parse({
    provider: parsed[`MODEL_${tier}_PROVIDER`],
    url: parsed[`MODEL_${tier}_URL`],
    apiKey: parsed[`MODEL_${tier}_API_KEY`],
    model: parsed[`MODEL_${tier}_MODEL`],
    timeoutMs: parsed[`MODEL_${tier}_TIMEOUT_MS`],
    chain: parsed[`MODEL_CHAIN_${tier}`],
  });
}

/** Fails fast at startup with one line per bad variable; values are never echoed, so secrets stay out of logs. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => {
        const name = issue.path.join('.');
        const isMissing = issue.code === 'invalid_type' && env[name] === undefined;
        return `${name}: ${isMissing ? 'is required' : issue.message}`;
      }),
    );
  }
  const parsed: Record<string, unknown> = result.data;
  const issues: string[] = [];
  const unknownLinks = [...result.data.DECISION_CHAIN].filter((id) => !DECISION_PROVIDERS.some((known) => known === id));
  if (unknownLinks.length > 0) issues.push(`DECISION_CHAIN: unknown provider(s) ${unknownLinks.join(', ')}`);
  for (const tier of ['LOW', 'HIGH'] as const) {
    const chain = tierOf(parsed, tier).chain;
    const unknown = chain.filter((id) => !MODEL_PROVIDERS.some((known) => known === id));
    if (unknown.length > 0) issues.push(`MODEL_CHAIN_${tier}: unknown provider(s) ${unknown.join(', ')}`);
  }
  const usesAzureDevOps = result.data.VCS_PROVIDER === 'azure_devops';
  const hasAdoTarget = Boolean(result.data.VCS_ORG_URL && result.data.VCS_PROJECT && result.data.VCS_REPOSITORY);
  if (usesAzureDevOps && !hasAdoTarget) issues.push('VCS_ORG_URL, VCS_PROJECT and VCS_REPOSITORY are required when VCS_PROVIDER=azure_devops');
  if (result.data.IMPROVE_PROPOSE_HOURS > 0 && result.data.IMPROVE_PROPOSE_OPEN_PR && result.data.VCS_PROVIDER === 'none') issues.push('VCS_PROVIDER must name a code host when IMPROVE_PROPOSE_OPEN_PR=true');
  if (result.data.AGENT_RUNNER === 'scripted' && !result.data.AGENT_RUNNER_SCRIPT_DIR) issues.push('AGENT_RUNNER_SCRIPT_DIR is required when AGENT_RUNNER=scripted');
  if (result.data.EVENTS_READ_TOKEN !== undefined && result.data.EVENTS_READ_TOKEN === result.data.WEBHOOK_SECRET) issues.push('EVENTS_READ_TOKEN must differ from WEBHOOK_SECRET');
  const gateToken = result.data.GATE_APPROVE_TOKEN;
  if (gateToken !== undefined && (gateToken === result.data.WEBHOOK_SECRET || gateToken === result.data.EVENTS_READ_TOKEN)) issues.push('GATE_APPROVE_TOKEN must differ from WEBHOOK_SECRET and EVENTS_READ_TOKEN');
  const operatorToken = result.data.AEEP_OPERATOR_TOKEN;
  if (operatorToken !== undefined && (operatorToken === result.data.WEBHOOK_SECRET || operatorToken === result.data.EVENTS_READ_TOKEN || operatorToken === gateToken))
    issues.push('AEEP_OPERATOR_TOKEN must differ from WEBHOOK_SECRET, EVENTS_READ_TOKEN and GATE_APPROVE_TOKEN');
  if (result.data.SOURCE_ADAPTERS.includes('slack')) {
    if (result.data.SOURCE_SECRETS.slack === undefined) issues.push('SOURCE_SECRETS needs a "slack" entry (the app\'s signing secret) when SOURCE_ADAPTERS includes slack; WEBHOOK_SECRET is never used for it. Fix: export SOURCE_SECRETS=\'{"slack":"<signing secret>"}\' in the shell that starts the gateway');
    if (result.data.CHAT_ALLOWED_WORKSPACES.length === 0) issues.push('CHAT_ALLOWED_WORKSPACES is required when SOURCE_ADAPTERS includes slack. Fix: npm run factory -- config set CHAT_ALLOWED_WORKSPACES=<workspace id>');
    if (result.data.DELIVERY_ID_TTL_MINUTES === 0) issues.push('DELIVERY_ID_TTL_MINUTES must be above 0 when SOURCE_ADAPTERS includes slack, so a resent message does not run again. Fix: npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60');
    if (!result.data.JOB_LEDGER_ENABLED) issues.push('JOB_LEDGER_ENABLED must be true when SOURCE_ADAPTERS includes slack: a message is remembered as received, so a job kept only in memory would be lost in a restart and its resend refused. Fix: npm run factory -- config set JOB_LEDGER_ENABLED=true');
  }
  if (result.data.SOURCE_ADAPTERS.includes('teams')) {
    const token = result.data.SOURCE_SECRETS.teams;
    if (token === undefined) issues.push('SOURCE_SECRETS needs a "teams" entry (the outgoing webhook\'s security token) when SOURCE_ADAPTERS includes teams; WEBHOOK_SECRET is never used for it. Fix: export SOURCE_SECRETS=\'{"teams":"<security token>"}\' in the shell that starts the gateway');
    else if (!/^[A-Za-z0-9+/]+={0,2}$/.test(token) || Buffer.from(token, 'base64').length < 16) issues.push('SOURCE_SECRETS "teams" entry must be the security token exactly as shown when the webhook was created (base64). Fix: copy it again into SOURCE_SECRETS in the shell that starts the gateway');
    if (result.data.CHAT_ALLOWED_TENANTS.length === 0) issues.push('CHAT_ALLOWED_TENANTS is required when SOURCE_ADAPTERS includes teams. Fix: npm run factory -- config set CHAT_ALLOWED_TENANTS=<tenant id>');
    if (result.data.DELIVERY_ID_TTL_MINUTES === 0) issues.push('DELIVERY_ID_TTL_MINUTES must be above 0 when SOURCE_ADAPTERS includes teams, so a resent message does not run again. Fix: npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60');
    if (!result.data.JOB_LEDGER_ENABLED) issues.push('JOB_LEDGER_ENABLED must be true when SOURCE_ADAPTERS includes teams: a message is remembered as received, so a job kept only in memory would be lost in a restart and its resend refused. Fix: npm run factory -- config set JOB_LEDGER_ENABLED=true');
  }
  const ticketAdapter = result.data.TICKET_ADAPTER;
  if (TOKEN_TICKET_ADAPTERS.includes(ticketAdapter) && !result.data.TICKET_TOKEN) issues.push(`TICKET_TOKEN is required when TICKET_ADAPTER=${ticketAdapter}`);
  const ticketAddress = result.data.TICKET_URL ?? (ticketAdapter === 'azure-devops-boards' ? result.data.VCS_ORG_URL : undefined);
  if (ADDRESS_TICKET_ADAPTERS.includes(ticketAdapter) && ticketAddress === undefined) issues.push(`TICKET_URL is required when TICKET_ADAPTER=${ticketAdapter}`);
  if (ADDRESS_TICKET_ADAPTERS.includes(ticketAdapter) && result.data.TICKET_URL === undefined && ticketAddress !== undefined && !ticketAddress.startsWith('https://')) issues.push(`VCS_ORG_URL must start with https:// when it is the tracker address for TICKET_ADAPTER=${ticketAdapter}; or set TICKET_URL`);
  if (result.data.PERSONAS_PROJECT_DIR !== undefined && result.data.PERSONAS_DIR === undefined) issues.push('PERSONAS_PROJECT_DIR needs PERSONAS_DIR: project files can only narrow the defaults');
  if (result.data.PR_TEMPLATE !== undefined && result.data.PR_TEMPLATES_DIR === undefined) issues.push('PR_TEMPLATE needs PR_TEMPLATES_DIR');
  if (result.data.COST_LIMIT !== undefined && result.data.COST_PRICING_PATH === undefined) issues.push('COST_LIMIT needs cost tracking: COST_PRICING_PATH must not be none');
  const protectedPathsOn = result.data.HOOKS_ENABLED.includes('protected-paths');
  if (protectedPathsOn && result.data.HOOK_PROTECTED_PATHS.length === 0) issues.push('HOOK_PROTECTED_PATHS is required when HOOKS_ENABLED includes protected-paths');
  const unsupportedGlobs = result.data.HOOK_PROTECTED_PATHS.filter((glob) => protectedPathPrefix(glob) === undefined);
  if (unsupportedGlobs.length > 0) issues.push(`HOOK_PROTECTED_PATHS: only "dir/**" or a plain path is supported, not ${unsupportedGlobs.join(', ')}`);
  if (result.data.AGENT_REUSE_SESSION) {
    const implementRunner = result.data.AGENT_RUNNER_IMPLEMENT ?? result.data.AGENT_RUNNER;
    const repairRunner = result.data.AGENT_RUNNER_REPAIR ?? result.data.AGENT_RUNNER;
    if (implementRunner !== 'claude-code' || repairRunner !== 'claude-code') issues.push('AGENT_REUSE_SESSION needs claude-code to run both the first edit and the repairs (only it lets the factory name a session)');
  }
  const scriptedRoles = (['AGENT_RUNNER_IMPLEMENT', 'AGENT_RUNNER_REPAIR', 'AGENT_RUNNER_REVIEW'] as const).filter((key) => result.data[key] === 'scripted');
  if (scriptedRoles.length > 0 && !result.data.AGENT_RUNNER_SCRIPT_DIR) issues.push(`${scriptedRoles.join(', ')}: scripted needs AGENT_RUNNER_SCRIPT_DIR`);
  const usesAgentReview = result.data.REVIEWER_ADAPTER === 'persona-agent';
  if (usesAgentReview && result.data.PERSONAS_DIR === undefined) issues.push('REVIEWER_ADAPTER=persona-agent needs PERSONAS_DIR: the persona guard is what keeps a reviewer from editing files');
  if (result.data.SCAN_ADAPTERS.includes('agent') && result.data.PERSONAS_DIR === undefined) issues.push('SCAN_ADAPTERS=agent needs PERSONAS_DIR: the persona guard is what keeps the improver from editing files');
  if (!usesAgentReview && result.data.REVIEW_PANEL.length > 0) issues.push('REVIEW_PANEL needs REVIEWER_ADAPTER=persona-agent');
  if (new Set(result.data.REVIEW_PANEL).size !== result.data.REVIEW_PANEL.length) issues.push('REVIEW_PANEL lists the same reviewer twice');
  if (new Set(result.data.SCORERS_ENABLED).size !== result.data.SCORERS_ENABLED.length) issues.push('SCORERS_ENABLED lists the same scorer twice');
  if (issues.length > 0) throw new ConfigError(issues);

  const data = withDefaultScanner(result.data);
  const scansDisabled = scanIssues(data);
  const scans = scansDisabled.length === 0 ? {} : { SCAN_ENABLED: false };
  return { ...data, ...scans, scansDisabled, models: { low: tierOf(parsed, 'LOW'), high: tierOf(parsed, 'HIGH') } };
}

/** The shipped personas; the read-only `improver` there is what keeps the default agent scanner from editing. */
export const SHIPPED_PERSONAS_DIR = path.join(FACTORY_CHECKOUT_PATH, 'personas');

/**
 * Scans switched on with no scanner named get the agent scanner, so `SCAN_ENABLED=true` alone works. It needs the
 * persona guard, so an unset PERSONAS_DIR becomes the shipped folder; a folder a person chose is kept.
 */
export function withDefaultScanner<T extends { SCAN_ENABLED: boolean; SCAN_ADAPTERS: readonly string[]; PERSONAS_DIR?: string | undefined }>(data: T): T {
  if (!data.SCAN_ENABLED || data.SCAN_ADAPTERS.length > 0) return data;
  return { ...data, SCAN_ADAPTERS: ['agent'], PERSONAS_DIR: data.PERSONAS_DIR ?? SHIPPED_PERSONAS_DIR };
}

/** Cross-field rules for scans. Silent while SCAN_ENABLED is false. */
function scanIssues(data: Pick<z.infer<typeof configSchema>, 'SCAN_ENABLED' | 'SCAN_ADAPTERS' | 'SCAN_COMMAND' | 'SCAN_DRY_RUN' | 'SCAN_TICKET_PROJECT'>): string[] {
  if (!data.SCAN_ENABLED) return [];
  const issues: string[] = [];
  if (data.SCAN_ADAPTERS.length === 0) issues.push('SCAN_ADAPTERS is required when SCAN_ENABLED=true (use command)');
  if (data.SCAN_ADAPTERS.includes('command') && !data.SCAN_COMMAND) issues.push('SCAN_COMMAND is required when SCAN_ADAPTERS includes command');
  if (!data.SCAN_DRY_RUN && !data.SCAN_TICKET_PROJECT) issues.push('SCAN_TICKET_PROJECT is required when SCAN_DRY_RUN=false');
  return issues;
}

const scanOnlySchema = configSchema.pick({
  SCAN_ENABLED: true, SCAN_ADAPTERS: true, SCAN_COMMAND: true, SCAN_COMMAND_DIMENSION: true, SCAN_SCHEDULE: true, SCAN_DRY_RUN: true, SCAN_MAX_TICKETS_PER_RUN: true,
  SCAN_MIN_SEVERITY: true, SCAN_TIMEOUT_MS: true, SCAN_TICKET_PROJECT: true, SCAN_TICKET_TYPE: true, SQLITE_DB_PATH: true, SQLITE_JOURNAL_MODE: true, REPO_PATH: true,
  TICKET_ADAPTER: true, TICKET_DIR: true, TICKET_TOKEN: true, TICKET_URL: true, TICKET_USER: true, VCS_ORG_URL: true, VCS_PROVIDER: true, SELF_IMPROVE_MODE: true,
});

export type ScanOnlyConfig = z.infer<typeof scanOnlySchema>;

/** For `factory scan run`: the scan settings alone, so it works before a webhook secret exists. */
export function loadScanConfig(env: NodeJS.ProcessEnv): ScanOnlyConfig {
  const result = scanOnlySchema.safeParse(env);
  if (!result.success) throw new ConfigError(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  const issues = scanIssues(result.data);
  if (issues.length > 0) throw new ConfigError(issues);
  return result.data;
}

const toolingSchema = configSchema.pick({ AGENT_RUNNER: true, AGENT_RUNNER_BIN: true, AGENT_RUNNER_IMPLEMENT: true, AGENT_RUNNER_REPAIR: true, AGENT_RUNNER_REVIEW: true, AGENT_RUNNER_SCRIPT_DIR: true, VCS_PROVIDER: true, TICKET_TEMPLATE_DIR: true, REPO_PATH: true, REPO_URL: true });

export type ToolingConfig = z.infer<typeof toolingSchema>;

/** The subset the doctor needs; it must run before any secret exists, so WEBHOOK_SECRET is not required here. */
export function loadToolingConfig(env: NodeJS.ProcessEnv): ToolingConfig {
  const result = toolingSchema.safeParse(env);
  if (!result.success) throw new ConfigError(result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  return result.data;
}

/** Commands are split on whitespace and run without a shell, so pipes and quotes are not supported. */
export function parseVerifyCommands(verifyCommands: string): string[][] {
  return verifyCommands
    .split(';')
    .map((command) => command.trim())
    .filter((command) => command.length > 0)
    .map((command) => command.split(/\s+/));
}
