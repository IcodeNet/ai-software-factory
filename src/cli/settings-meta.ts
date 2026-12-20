/** What a setting holds. `list` is comma-separated; `size` looks like 256kb. */
export type SettingType = 'string' | 'integer' | 'number' | 'boolean' | 'url' | 'path' | 'enum' | 'list' | 'json' | 'size';

export interface SettingMeta {
  group: string;
  type: SettingType;
  description: string;
  secret?: true;
  requiredWhen?: string;
}

/**
 * env.ts carries no group, description or secret flag, so they live here. settings.test.ts fails when this table
 * and the keys loadConfig reads drift apart. Text stays vendor-neutral: vendors appear only as adapter ids.
 */
export const SETTING_META: Record<string, SettingMeta> = {
  NODE_ENV: { group: 'server', type: 'enum', description: 'Run mode.' },
  PORT: { group: 'server', type: 'integer', description: 'HTTP port.' },
  LOG_LEVEL: { group: 'server', type: 'enum', description: 'Log level, or silent.' },
  REQUEST_BODY_LIMIT: { group: 'server', type: 'size', description: 'Largest webhook body; bigger bodies get 413.' },
  SHUTDOWN_TIMEOUT_MS: { group: 'server', type: 'integer', description: 'How long a stop signal waits for the running ticket.' },
  FACTORY_DEFINITION: { group: 'server', type: 'path', description: 'A factory.json read at startup under the shell and .env; blank means none.' },
  WEBHOOK_SECRET: { group: 'webhook', type: 'string', secret: true, description: 'Signing key for webhooks, at least 16 characters.' },

  DECISION_PROVIDER: { group: 'decision', type: 'enum', description: 'Decision adapter id.' },
  DECISION_CHAIN: { group: 'decision', type: 'list', description: 'Decision adapter ids tried in order; keyword is always last.' },
  DECISION_URL: { group: 'decision', type: 'url', description: 'Decision endpoint; blank means the adapter default.' },
  DECISION_API_KEY: { group: 'decision', type: 'string', secret: true, description: 'Key for a hosted decision adapter.' },
  DECISION_MODEL: { group: 'decision', type: 'string', description: 'Decision model or deployment name.' },
  DECISION_AUTH: { group: 'decision', type: 'enum', description: 'Header style for the decision key.' },
  DECISION_PRESET: { group: 'decision', type: 'enum', description: 'Endpoint shape for adapters that support more than one host.' },
  DECISION_TIMEOUT_MS: { group: 'decision', type: 'integer', description: 'Decision request timeout.' },
  DECISION_NEEDS_CODE_THRESHOLD: { group: 'decision', type: 'number', description: 'Probability above which a ticket needs code.' },
  DECISION_REVIEW_THRESHOLD: { group: 'decision', type: 'number', description: 'Criteria match needed to approve.' },
  DECISION_FLAW_THRESHOLD: { group: 'decision', type: 'number', description: 'Flaw risk at or above which review rejects.' },
  DECISION_MIN_CONFIDENCE: { group: 'decision', type: 'number', description: 'Below this, triage flags the ticket for a person.' },

  MODEL_LOW_PROVIDER: { group: 'models', type: 'enum', description: 'Low-tier model adapter id.' },
  MODEL_LOW_URL: { group: 'models', type: 'url', description: 'Low-tier endpoint; blank means the adapter default.' },
  MODEL_LOW_API_KEY: { group: 'models', type: 'string', secret: true, description: 'Low-tier key, for hosted endpoints.' },
  MODEL_LOW_MODEL: { group: 'models', type: 'string', description: 'Low-tier model tag.' },
  MODEL_LOW_TIMEOUT_MS: { group: 'models', type: 'integer', description: 'Low-tier request timeout.' },
  MODEL_CHAIN_LOW: { group: 'models', type: 'list', description: 'Low-tier model adapter ids tried in order.' },
  MODEL_HIGH_PROVIDER: { group: 'models', type: 'enum', description: 'High-tier model adapter id.' },
  MODEL_HIGH_URL: { group: 'models', type: 'url', description: 'High-tier endpoint; blank means the adapter default.' },
  MODEL_HIGH_API_KEY: { group: 'models', type: 'string', secret: true, description: 'High-tier key, for hosted endpoints.' },
  MODEL_HIGH_MODEL: { group: 'models', type: 'string', description: 'High-tier model tag.' },
  MODEL_HIGH_TIMEOUT_MS: { group: 'models', type: 'integer', description: 'High-tier request timeout.' },
  MODEL_CHAIN_HIGH: { group: 'models', type: 'list', description: 'High-tier model adapter ids tried in order.' },

  AGENT_RUNNER: { group: 'agent', type: 'enum', description: 'Agent runner adapter id.' },
  AGENT_RUNNER_IMPLEMENT: { group: 'agent', type: 'enum', description: 'Runner for the first edit; blank means AGENT_RUNNER.' },
  AGENT_REUSE_SESSION: { group: 'agent', type: 'boolean', description: 'Repairs continue the first edit\'s agent session. Needs claude-code for the first edit and the repairs.' },
  AGENT_RESOURCES: { group: 'agent', type: 'list', description: 'Repo files the factory gives the first agent run, such as AGENTS.md and docs/glossary.md; blank gives none.' },
  AGENT_RUNNER_REPAIR: { group: 'agent', type: 'enum', description: 'Runner for repair runs; blank means AGENT_RUNNER.' },
  AGENT_RUNNER_REVIEW: { group: 'agent', type: 'enum', description: 'Runner for reviewer agents; blank means AGENT_RUNNER.' },
  AGENT_RUNNER_BIN: { group: 'agent', type: 'path', description: 'Path or name of the runner binary; blank means the runner default.' },
  AGENT_RUNNER_SCRIPT_DIR: { group: 'agent', type: 'path', requiredWhen: 'AGENT_RUNNER=scripted', description: 'Folder of numbered attempt folders.' },
  AGENT_HUB_URL: { group: 'agent', type: 'url', description: 'Hub endpoint for runners that use one.' },
  AGENT_TIMEOUT_MS: { group: 'agent', type: 'integer', description: 'Time limit for one agent run.' },

  SQLITE_DB_PATH: { group: 'memory', type: 'path', description: 'Lesson store file; the folder is created if missing.' },
  SQLITE_JOURNAL_MODE: { group: 'memory', type: 'enum', description: 'WAL locally; DELETE on network shares.' },

  SCALE_QUEUE_ACCOUNT: { group: 'scale', type: 'string', description: 'Storage account for the scale-to-zero signal. Unset keeps the gateway always on.' },
  SCALE_QUEUE_NAME: { group: 'scale', type: 'string', description: 'Queue name for the scale-to-zero signal.' },

  INDEPENDENT_TESTS: { group: 'review', type: 'boolean', description: 'Run a second, blind agent\'s tests from the ticket text. A one-line PR note; never blocks.' },
  INDEPENDENT_TESTS_TIMEOUT_MS: { group: 'review', type: 'integer', description: 'Time limit for the blind agent run and its test.' },

  REPO_PATH: { group: 'repo', type: 'path', description: 'The repository the factory works on. Default: the factory\'s own checkout, so it can improve itself.' },
  REPO_URL: { group: 'repo', type: 'string', description: 'Cloned at startup when REPO_PATH has no git folder.' },
  BASE_BRANCH: { group: 'repo', type: 'string', description: 'Base branch for worktrees and pull requests.' },
  VERIFY_COMMANDS: { group: 'repo', type: 'string', description: 'Semicolon-separated checks, run without a shell.' },
  VERIFY_TIMEOUT_MS: { group: 'repo', type: 'integer', description: 'Time limit for each verify command.' },
  MAX_ATTEMPTS: { group: 'repo', type: 'integer', description: 'Verify attempts before quarantine, 1 to 3.' },
  COMMIT_AUTHOR_NAME: { group: 'vcs', type: 'string', description: 'Name on every commit the factory makes. The pull request itself belongs to the VCS_TOKEN account.' },
  COMMIT_AUTHOR_EMAIL: { group: 'vcs', type: 'string', description: 'Email on every commit the factory makes.' },

  VCS_PROVIDER: { group: 'vcs', type: 'enum', description: 'none pushes a branch only; the others also open a pull request.' },
  VCS_TOKEN: { group: 'vcs', type: 'string', secret: true, description: 'Token for pushing and opening pull requests.' },
  VCS_ORG_URL: { group: 'vcs', type: 'url', requiredWhen: 'VCS_PROVIDER=azure_devops', description: 'Organisation URL.' },
  VCS_PROJECT: { group: 'vcs', type: 'string', requiredWhen: 'VCS_PROVIDER=azure_devops', description: 'Project name.' },
  VCS_REPOSITORY: { group: 'vcs', type: 'string', requiredWhen: 'VCS_PROVIDER=azure_devops', description: 'Repository name.' },
  AEEP_PR_GATEWAY_ENABLED: { group: 'vcs', type: 'boolean', description: 'False (default) keeps AEEP pull-request creation blocked and adds no task and no provider call. True composes the gateway and the repair job at start-up, and they start only if every required piece is present and the repair credential matches AEEP_GATEWAY_AUTHOR_ID; otherwise nothing is registered. Keep it false until the required gateway check and the ruleset exist.' },
  AEEP_GATEWAY_AUTHOR_ID: { group: 'vcs', type: 'integer', description: 'Numeric id of the gateway bot account (not its login, the App id or the installation id). Read only when AEEP_PR_GATEWAY_ENABLED is true. Only a pull request this account opened is trusted, and the repair credential must act as this account, or the gateway refuses to start the repair job.' },

  EVENTS_READ_TOKEN: { group: 'events', type: 'string', secret: true, description: 'Turns on the read-only event routes; differs from WEBHOOK_SECRET.' },
  EVENTS_RETENTION_DAYS: { group: 'events', type: 'integer', description: 'Run events older than this are purged at startup and every JOB_LEDGER_PURGE_HOURS.' },
  MCP_TOOL_CALLS_PER_MINUTE: { group: 'events', type: 'integer', description: 'Tool calls the read-only factory MCP server answers, all tools together: a burst of up to this many, then this many a minute on average. Blank means 60. Over it, a tool returns an error that says when to retry.' },
  OTEL_EXPORT_ENABLED: { group: 'events', type: 'boolean', description: 'False (default) sends nothing. Only the word true sends run events as OpenTelemetry traces to OTEL_EXPORTER_OTLP_ENDPOINT; it does nothing while that is blank. Any other value is rejected at startup.' },
  OTEL_EXPORTER_OTLP_ENDPOINT: { group: 'events', type: 'url', description: 'Base address of an OpenTelemetry collector (OTLP over HTTP); v1/traces is added to its path (no query or fragment allowed). Read only when OTEL_EXPORT_ENABLED is true.' },
  OTEL_EXPORTER_OTLP_HEADERS: { group: 'events', type: 'string', secret: true, description: 'Extra request headers for the collector, as name=value pairs separated by commas, for example an access key. Never logged. Plain http to a host that is not local or on a private network logs one start-up warning.' },
  OTEL_EXPORTER_OTLP_TIMEOUT: { group: 'events', type: 'integer', description: 'Milliseconds one export request may take (100 to 60000); a request that takes longer is abandoned and its spans are dropped.' },
  TICKET_TEMPLATE_DIR: { group: 'templates', type: 'path', description: 'Folder of ticket templates intake checks against.' },

  GATE_APPROVE_TOKEN: { group: 'gates', type: 'string', secret: true, description: 'Turns on the gate review routes; differs from the other tokens.' },
  GATE_EXPIRY_HOURS: { group: 'gates', type: 'integer', description: 'How long a gate waits for a decision.' },
  RETRIEVAL_DOCS_DIR: { group: 'gates', type: 'path', description: 'Docs the defect responder may cite; blank means lessons only.' },
  OWNER_RESOLVERS: { group: 'gates', type: 'list', description: 'Owner lookups, tried in order.' },
  OWNER_STATIC_MAP: { group: 'gates', type: 'path', description: 'JSON map for the static owner resolver.' },
  DEFECT_FIX_CONFIDENCE: { group: 'gates', type: 'number', description: 'A fix is tried only at or above this confidence.' },

  ROUTING_RULES_PATH: { group: 'edges', type: 'path', description: 'JSON rules that pick a workflow per event.' },
  SOURCE_ADAPTERS: { group: 'edges', type: 'list', description: 'Inbound source adapter ids.' },
  SOURCE_SECRETS: { group: 'edges', type: 'json', secret: true, description: 'Per-source signing secrets as JSON.' },
  SOURCE_DROP_DIR: { group: 'edges', type: 'path', description: 'Folder the file source reads.' },
  SOURCE_PROJECTS: { group: 'edges', type: 'list', description: 'Drop-folder projects the file source may read.' },
  DEDUPE_WINDOW_MINUTES: { group: 'edges', type: 'integer', description: 'Repeats of one event fingerprint inside this window are dropped.' },
  TICKET_ADAPTER: { group: 'edges', type: 'enum', description: 'Ticket output adapter id.' },
  TICKET_DIR: { group: 'edges', type: 'path', description: 'Where the file ticket adapter writes.' },
  TICKET_TOKEN: { group: 'edges', type: 'string', secret: true, requiredWhen: 'TICKET_ADAPTER=github-issues, jira or azure-devops-boards', description: 'Token for a hosted ticket adapter.' },
  TICKET_URL: { group: 'edges', type: 'url', requiredWhen: 'TICKET_ADAPTER=jira or azure-devops-boards', description: 'The tracker\'s own https address (the site, or the organisation). For azure-devops-boards, TICKET_URL (or VCS_ORG_URL when unset) must be https. Write-back only comments on tickets whose link is under it.' },
  TICKET_USER: { group: 'edges', type: 'string', description: 'Account name sent with TICKET_TOKEN as basic auth, for a tracker site that wants one (a Jira Cloud site: the account email). Unset sends the token as a bearer token.' },
  TICKET_WRITE_BACK: { group: 'edges', type: 'enum', description: 'on posts each ticket\'s result as one comment on the ticket it came from. Posts where the ticket came from matches TICKET_ADAPTER: github-issues, jira or azure-devops-boards tickets received at their /sources route, and jira or azure-devops-boards tickets at the tracker webhook route (stdout prints it instead).' },
  NOTIFY_ADAPTER: { group: 'edges', type: 'enum', description: 'Notice output adapter id.' },
  NOTIFY_DIR: { group: 'edges', type: 'path', description: 'Where the file notice adapter writes.' },
  NOTIFY_QUIET: { group: 'edges', type: 'boolean', description: 'Send a defect notice only when the diagnosis is confident enough to act on; the ticket comment is always written.' },
  DEFECT_HYPOTHESES: { group: 'edges', type: 'integer', description: 'How many diagnoses to ask for per defect (1 to 5). The best cited one wins; each costs one model call.' },

  RISK_TAXONOMY_PATH: { group: 'risk', type: 'path', description: 'JSON risk taxonomy; unset keeps risk capture off.' },
  RISK_PROJECTS: { group: 'risk', type: 'list', description: 'Projects a risk scan may read; empty allows none.' },
  RISK_RETENTION_DAYS: { group: 'risk', type: 'integer', description: 'Stored risk signals older than this are purged at startup and every JOB_LEDGER_PURGE_HOURS.' },
  RISK_MIN_SCORE: { group: 'risk', type: 'integer', description: 'Scored risks below this are not drafted.' },
  RISK_TICKET_TEMPLATE: { group: 'risk', type: 'path', requiredWhen: 'RISK_TAXONOMY_PATH is set', description: 'Template the risk drafts follow.' },
  RISK_TICKET_PROJECT: { group: 'risk', type: 'string', description: 'Tracker project key for risk tickets.' },
  RISK_TICKET_TYPE: { group: 'risk', type: 'string', description: 'Tracker work-item type for risk tickets.' },

  PERSONAS_DIR: { group: 'personas', type: 'path', description: 'Persona files agent runs are held to; unset means not enforced.' },
  PERSONAS_PROJECT_DIR: { group: 'personas', type: 'path', description: 'Project overrides that may only narrow the defaults.' },
  HOOKS_ENABLED: { group: 'personas', type: 'list', description: 'Built-in pipeline hook ids.' },
  REFUSED_WORK_DIR: { group: 'personas', type: 'path', description: 'Local folder for the patch of a run a persona refused. Never pushed.' },
  HOOK_PROTECTED_PATHS: { group: 'personas', type: 'list', requiredWhen: 'HOOKS_ENABLED includes protected-paths', description: 'Paths that block a pull request: dir/** or a plain path.' },
  PR_TEMPLATES_DIR: { group: 'personas', type: 'path', description: 'A directory of PR body templates, one .md file per template. Unset means the built-in body.' },
  PR_TEMPLATE: { group: 'personas', type: 'string', requiredWhen: 'PR_TEMPLATES_DIR is set', description: 'Name (without .md) of the active template in PR_TEMPLATES_DIR. Pick it on the Setup page.' },

  JOB_LEDGER_ENABLED: { group: 'intake', type: 'boolean', description: 'Save each job before the 202 and re-queue unfinished ones at startup.' },
  JOB_LEDGER_RETENTION_DAYS: { group: 'intake', type: 'integer', description: 'Finished ledger rows older than this are purged.' },
  JOB_LEDGER_PURGE_HOURS: { group: 'intake', type: 'integer', description: 'Hours between ledger, run event, delivery id and risk signal purges while running; 0 is startup only.' },
  DELIVERY_ID_TTL_MINUTES: { group: 'intake', type: 'integer', description: 'How long a sender delivery id is remembered; 0 is off.' },
  WEBHOOK_RATE_LIMIT_PER_MINUTE: { group: 'intake', type: 'integer', description: 'Requests per minute per source; 0 is off.' },
  WEBHOOK_MAX_AGE_SECONDS: { group: 'intake', type: 'integer', description: 'Refuse older signed deliveries; 0 is off.' },

  AGENT_IDLE_TIMEOUT_MS: { group: 'safety', type: 'integer', description: 'Quarantine after this long with no agent output; 0 is off.' },
  REVIEWER_ADAPTER: { group: 'decision', type: 'enum', description: 'decision-score (default) or persona-agent: read-only reviewer agents that return findings.' },
  PREPARE_COMMANDS: { group: 'safety', type: 'string', description: 'Commands run in the new worktree before the agent starts, separated by semicolons; blank means none.' },
  DELIVERY_CHECK_COMMANDS: { group: 'safety', type: 'string', description: 'Commands run after the commit and before the push, separated by semicolons; a failure quarantines the ticket and pushes nothing. Blank means none.' },
  DELIVERY_CHECK_TIMEOUT_MS: { group: 'safety', type: 'integer', description: 'Time limit for each delivery check command.' },
  PREPARE_TIMEOUT_MS: { group: 'safety', type: 'integer', description: 'Time limit for each prepare command.' },
  BASELINE_CHECK: { group: 'safety', type: 'boolean', description: 'Run the verify commands once on the untouched branch before the agent starts. If they fail, the ticket is held and the agent is not run. Default on; costs one extra check run per ticket.' },
  REVIEW_MAX_REASKS: { group: 'decision', type: 'integer', description: 'With persona-agent: asks again after a malformed reviewer answer (0 to 2).' },
  CHANGE_RISK_MODE: { group: 'safety', type: 'enum', description: 'off, note (PR body and event) or hold (keep high-risk changes for a person).' },
  REVIEW_PANEL: { group: 'decision', type: 'list', description: 'With persona-agent: reviewer personas that must all approve.' },
  HEAL_STOP_ON_NO_PROGRESS: { group: 'safety', type: 'boolean', description: 'Stop healing when two failures in a row look the same.' },

  SCAN_ENABLED: { group: 'scans', type: 'boolean', description: 'Turn on scheduled gap scans (testing, security, design). Off by default.' },
  SCAN_ADAPTERS: { group: 'scans', type: 'list', description: 'Which scanners run: agent (default when scans are on; suggests small fixes, never edits), command (your own tool) and stryker (mutation tests).' },
  SCAN_COMMAND: { group: 'scans', type: 'string', requiredWhen: 'SCAN_ADAPTERS includes command', description: 'Program and arguments to run in the repository. It prints one JSON finding per line. With only stryker listed, it replaces npx stryker run.' },
  SCAN_COMMAND_DIMENSION: { group: 'scans', type: 'enum', description: 'What that command looks for: testing, security, design or other.' },
  SCAN_SCHEDULE: { group: 'scans', type: 'string', description: 'How often each kind of scan runs, like testing=weekly,security=daily.' },
  SCAN_DRY_RUN: { group: 'scans', type: 'boolean', description: 'True (default) shows the tickets it would make and sends none.' },
  SCAN_MAX_TICKETS_PER_RUN: { group: 'scans', type: 'integer', description: 'Most tickets one scan may make; the rest wait for the next run.' },
  SCAN_MIN_SEVERITY: { group: 'scans', type: 'enum', description: 'Findings below this (low, medium, high) are listed but not ticketed.' },
  SCAN_TIMEOUT_MS: { group: 'scans', type: 'integer', description: 'Stop a scan that runs longer than this.' },
  SCAN_TICKET_PROJECT: { group: 'scans', type: 'string', requiredWhen: 'SCAN_DRY_RUN is false', description: 'Tracker project key that scan tickets go to.' },
  SCAN_TICKET_TYPE: { group: 'scans', type: 'string', description: 'Tracker work-item type for scan tickets.' },
  SELF_IMPROVE_MODE: { group: 'scans', type: 'enum', description: 'What happens to agent-scan suggestions: draft (a person sends each one on) or auto (each becomes a pull request by itself, never merged).' },

  CIRCUIT_FAILURE_THRESHOLD: { group: 'resilience', type: 'integer', description: 'Failures in a row before a provider is skipped; 0 is off.' },
  CIRCUIT_COOLDOWN_SECONDS: { group: 'resilience', type: 'integer', description: 'How long a tripped provider is skipped.' },
  COST_PRICING_PATH: { group: 'resilience', type: 'path', description: 'Pricing JSON; per-run cost totals. Defaults to the shipped sample; set "none" to turn off.' },
  COST_LIMIT: { group: 'resilience', type: 'number', description: 'Spending limit in the price list currency. Once reached, no new agent run starts until the next period. Blank is no limit.' },
  COST_LIMIT_PERIOD: { group: 'resilience', type: 'enum', description: 'The period COST_LIMIT covers: day, week or month (UTC).' },
};
