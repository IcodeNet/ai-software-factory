import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ConfigError, FACTORY_CHECKOUT_PATH, loadConfig, loadScanConfig, loadToolingConfig, parseVerifyCommands, protectedPathPrefix } from './env';
import { DEFAULT_TOOL_CALLS_PER_MINUTE } from '../mcp/rate-limit';

const BASE = { WEBHOOK_SECRET: 'test-secret-0123456789' };
const TEAMS_ON = { SOURCE_ADAPTERS: 'teams', SOURCE_SECRETS: JSON.stringify({ teams: Buffer.from('sample-teams-signing-key-0001').toString('base64') }), CHAT_ALLOWED_TENANTS: 'a1b2c3d4-0000-4000-8000-000000000001', DELIVERY_ID_TTL_MINUTES: '60' };
const SLACK_ON = { SOURCE_ADAPTERS: 'slack', SOURCE_SECRETS: '{"slack":"test-source-signing-secret"}', CHAT_ALLOWED_WORKSPACES: 'T0ACME001', DELIVERY_ID_TTL_MINUTES: '60' };

describe('loadConfig', () => {
  it('should default to free local providers when only the webhook secret is set', () => {
    const config = loadConfig(BASE);

    expect(config).toMatchObject({ PORT: 3000, MAX_ATTEMPTS: 3, VCS_PROVIDER: 'github', DECISION_PROVIDER: 'keyword', AGENT_RUNNER: 'codex' });
    expect(config.models).toMatchObject({
      low: { provider: 'ollama', model: 'qwen2.5-coder:1.5b-instruct' },
      high: { provider: 'ollama', model: 'qwen2.5-coder:7b-instruct' },
    });
  });

  it('should throw a ConfigError naming the variable when the webhook secret is missing', () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
    expect(() => loadConfig({})).toThrow('WEBHOOK_SECRET: is required');
  });

  it('should leave FACTORY_DEFINITION unset when the value is blank', () => {
    expect(loadConfig({ ...BASE, FACTORY_DEFINITION: '  ' }).FACTORY_DEFINITION).toBeUndefined();
  });

  it('should treat an API key as unset when the value is blank or the none placeholder', () => {
    expect(loadConfig({ ...BASE, DECISION_API_KEY: '' }).DECISION_API_KEY).toBeUndefined();
    expect(loadConfig({ ...BASE, MODEL_HIGH_API_KEY: 'none' }).models.high.apiKey).toBeUndefined();
  });

  it('should reject more than three attempts when MAX_ATTEMPTS is too high', () => {
    expect(() => loadConfig({ ...BASE, MAX_ATTEMPTS: '5' })).toThrow(/MAX_ATTEMPTS/);
  });

  it('should require the organisation target when the provider is azure_devops', () => {
    expect(() => loadConfig({ ...BASE, VCS_PROVIDER: 'azure_devops' })).toThrow(/VCS_ORG_URL/);
  });

  it('should reject an unknown provider id when it appears in a chain', () => {
    expect(() => loadConfig({ ...BASE, DECISION_CHAIN: 'keyword,crystal-ball' })).toThrow('DECISION_CHAIN: unknown provider(s) crystal-ball');
  });

  it('should leave session reuse off when AGENT_REUSE_SESSION is not set', () => {
    expect(loadConfig(BASE).AGENT_REUSE_SESSION).toBe(false);
  });

  it('should accept session reuse when claude-code runs the first edit and the repairs', () => {
    expect(loadConfig({ ...BASE, AGENT_RUNNER: 'claude-code', AGENT_REUSE_SESSION: 'true' }).AGENT_REUSE_SESSION).toBe(true);
  });

  it('should refuse session reuse when the repairs go to a different runner', () => {
    expect(() => loadConfig({ ...BASE, AGENT_RUNNER: 'claude-code', AGENT_RUNNER_REPAIR: 'codex', AGENT_REUSE_SESSION: 'true' })).toThrow(/AGENT_REUSE_SESSION needs claude-code/);
  });

  it('should refuse session reuse when the runner cannot name sessions', () => {
    expect(() => loadConfig({ ...BASE, AGENT_RUNNER: 'codex', AGENT_REUSE_SESSION: 'true' })).toThrow(/AGENT_REUSE_SESSION needs claude-code/);
  });

  it('should reject an unknown decision provider when DECISION_PROVIDER is misspelt', () => {
    expect(() => loadConfig({ ...BASE, DECISION_PROVIDER: 'keywords' })).toThrow(/DECISION_PROVIDER/);
  });

  it('should allow 60 factory MCP tool calls a minute by default, the same number the server falls back to', () => {
    expect([loadConfig(BASE).MCP_TOOL_CALLS_PER_MINUTE, DEFAULT_TOOL_CALLS_PER_MINUTE]).toEqual([60, 60]);
  });

  it.each(['', ' ', '  \t '])('should treat the blank value %j of MCP_TOOL_CALLS_PER_MINUTE as unset', (value) => {
    expect(loadConfig({ ...BASE, MCP_TOOL_CALLS_PER_MINUTE: value }).MCP_TOOL_CALLS_PER_MINUTE).toBe(60);
  });

  it('should trim a padded MCP_TOOL_CALLS_PER_MINUTE', () => {
    expect(loadConfig({ ...BASE, MCP_TOOL_CALLS_PER_MINUTE: ' 7 ' }).MCP_TOOL_CALLS_PER_MINUTE).toBe(7);
  });

  it.each(['0', '-5', '1.5', 'many'])('should reject %s when MCP_TOOL_CALLS_PER_MINUTE is not a whole number of at least 1', (value) => {
    expect(() => loadConfig({ ...BASE, MCP_TOOL_CALLS_PER_MINUTE: value })).toThrow(/MCP_TOOL_CALLS_PER_MINUTE/);
  });

  it('should leave the event stream and templates off when neither is set', () => {
    const config = loadConfig(BASE);

    expect(config.EVENTS_READ_TOKEN).toBeUndefined();
    expect(config.TICKET_TEMPLATE_DIR).toBeUndefined();
    expect(config.EVENTS_RETENTION_DAYS).toBe(30);
  });

  it('should treat the read token as unset when the value is the none placeholder', () => {
    expect(loadConfig({ ...BASE, EVENTS_READ_TOKEN: 'none' }).EVENTS_READ_TOKEN).toBeUndefined();
  });

  it('should reject a short read token when EVENTS_READ_TOKEN is set', () => {
    expect(() => loadConfig({ ...BASE, EVENTS_READ_TOKEN: 'short' })).toThrow('EVENTS_READ_TOKEN: must be at least 16 characters long');
  });

  it('should reject the read token when it equals the webhook secret', () => {
    expect(() => loadConfig({ ...BASE, EVENTS_READ_TOKEN: BASE.WEBHOOK_SECRET })).toThrow('EVENTS_READ_TOKEN must differ from WEBHOOK_SECRET');
  });
});

describe('REPO_PATH default', () => {
  it('should default to the folder the factory runs from when REPO_PATH is not set', () => {
    expect(loadConfig(BASE).REPO_PATH).toBe(FACTORY_CHECKOUT_PATH);
  });

  it('should default to the factory folder when REPO_PATH is blank, as copied from .env.example', () => {
    expect(loadConfig({ ...BASE, REPO_PATH: '' }).REPO_PATH).toBe(FACTORY_CHECKOUT_PATH);
  });

  it('should use the given path when REPO_PATH is set', () => {
    expect(loadConfig({ ...BASE, REPO_PATH: '/work/other-repo' }).REPO_PATH).toBe('/work/other-repo');
  });

  it('should point at a folder that holds this package', () => {
    expect(fs.existsSync(path.join(FACTORY_CHECKOUT_PATH, 'package.json'))).toBe(true);
  });
});

describe('loadToolingConfig', () => {
  it('should default to the GitHub CLI and the default runner when no secret is set', () => {
    expect(loadToolingConfig({})).toEqual({ AGENT_RUNNER: 'codex', VCS_PROVIDER: 'github', REPO_PATH: FACTORY_CHECKOUT_PATH });
  });

  it('should reject an unknown VCS provider when VCS_PROVIDER is misspelt', () => {
    expect(() => loadToolingConfig({ VCS_PROVIDER: 'gitlab' })).toThrow(/VCS_PROVIDER/);
  });
});

describe('parseVerifyCommands', () => {
  it('should split commands and arguments when given a semicolon list', () => {
    expect(parseVerifyCommands('npm test; npx tsc --noEmit')).toEqual([
      ['npm', 'test'],
      ['npx', 'tsc', '--noEmit'],
    ]);
  });
});

describe('loadConfig defect-responder settings', () => {
  it('should default to a 72 hour expiry and the codeowners then git-blame chain when nothing is set', () => {
    expect(loadConfig(BASE)).toMatchObject({ GATE_EXPIRY_HOURS: 72, OWNER_RESOLVERS: ['codeowners', 'git-blame'], DEFECT_FIX_CONFIDENCE: 0.8 });
  });

  it('should reject an unknown owner resolver when OWNER_RESOLVERS is misspelt', () => {
    expect(() => loadConfig({ ...BASE, OWNER_RESOLVERS: 'codeowners,blame' })).toThrow(/OWNER_RESOLVERS/);
  });

  it('should reject the gate token when it equals the webhook secret', () => {
    expect(() => loadConfig({ ...BASE, GATE_APPROVE_TOKEN: BASE.WEBHOOK_SECRET })).toThrow('GATE_APPROVE_TOKEN must differ from WEBHOOK_SECRET and EVENTS_READ_TOKEN');
  });

  it('should reject a fix confidence above one when DEFECT_FIX_CONFIDENCE is too high', () => {
    expect(() => loadConfig({ ...BASE, DEFECT_FIX_CONFIDENCE: '1.5' })).toThrow(/DEFECT_FIX_CONFIDENCE/);
  });
});

describe('loadConfig pluggable edge settings', () => {
  it('should default to the generic-json source and the file ticket and notice adapters when nothing is set', () => {
    expect(loadConfig(BASE)).toMatchObject({ SOURCE_ADAPTERS: ['generic-json'], SOURCE_SECRETS: {}, TICKET_ADAPTER: 'file', NOTIFY_ADAPTER: 'file', DEDUPE_WINDOW_MINUTES: 30, SOURCE_PROJECTS: ['default'] });
    expect(loadConfig(BASE).ROUTING_RULES_PATH).toBeUndefined();
  });

  it('should reject an unknown source id when SOURCE_ADAPTERS is misspelt', () => {
    expect(() => loadConfig({ ...BASE, SOURCE_ADAPTERS: 'generic-json,pagerbell' })).toThrow(/SOURCE_ADAPTERS/);
  });

  it('should parse per-source secrets when SOURCE_SECRETS is a JSON object', () => {
    expect(loadConfig({ ...BASE, SOURCE_SECRETS: '{"sentry":"sample-sentry-secret-01"}' }).SOURCE_SECRETS).toEqual({ sentry: 'sample-sentry-secret-01' });
  });

  it('should name the variable without echoing the value when SOURCE_SECRETS is not JSON', () => {
    expect(() => loadConfig({ ...BASE, SOURCE_SECRETS: 'not-json-sample-secret' })).toThrow('SOURCE_SECRETS: must be a JSON object such as {"generic-json":"<secret>"}');
  });

  it('should reject a per-source secret when it is too short', () => {
    expect(() => loadConfig({ ...BASE, SOURCE_SECRETS: '{"sentry":"short"}' })).toThrow('SOURCE_SECRETS: invalid entries: sentry');
  });

  it('should refuse to start when slack is listed and SOURCE_SECRETS has no slack entry', () => {
    expect(() => loadConfig({ ...BASE, ...SLACK_ON, SOURCE_SECRETS: '' })).toThrow('SOURCE_SECRETS needs a "slack" entry');
  });

  it('should refuse to start when slack is listed and no workspace is allowed', () => {
    expect(() => loadConfig({ ...BASE, ...SLACK_ON, CHAT_ALLOWED_WORKSPACES: '' })).toThrow('CHAT_ALLOWED_WORKSPACES is required when SOURCE_ADAPTERS includes slack');
  });

  it('should refuse to start when slack is listed and the delivery-id store is off', () => {
    expect(() => loadConfig({ ...BASE, ...SLACK_ON, DELIVERY_ID_TTL_MINUTES: '0' })).toThrow('Fix: npm run factory -- config set DELIVERY_ID_TTL_MINUTES=60');
  });

  it('should refuse to start when teams is listed and SOURCE_SECRETS has no teams entry', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, SOURCE_SECRETS: '' })).toThrow('SOURCE_SECRETS needs a "teams" entry');
  });

  it('should refuse to start when teams is listed and only WEBHOOK_SECRET is set', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, SOURCE_SECRETS: '{"slack":"test-source-signing-secret"}' })).toThrow('WEBHOOK_SECRET is never used for it');
  });

  it('should refuse to start when the teams entry is not base64', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, SOURCE_SECRETS: '{"teams":"not base64 at all, sorry!"}' })).toThrow('must be the security token exactly as shown');
  });

  it('should refuse to start when teams is listed and no tenant is allowed', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, CHAT_ALLOWED_TENANTS: '' })).toThrow('CHAT_ALLOWED_TENANTS is required when SOURCE_ADAPTERS includes teams');
  });

  it('should refuse to start when teams is listed and the delivery-id store is off', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, DELIVERY_ID_TTL_MINUTES: '0' })).toThrow('DELIVERY_ID_TTL_MINUTES must be above 0 when SOURCE_ADAPTERS includes teams');
  });

  it('should refuse a tenant entry that is not a tenant id', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, CHAT_ALLOWED_TENANTS: 'acme' })).toThrow('each entry must be a tenant id');
  });

  it('should refuse to start when teams is listed and the job ledger is off', () => {
    expect(() => loadConfig({ ...BASE, ...TEAMS_ON, JOB_LEDGER_ENABLED: 'false' })).toThrow('JOB_LEDGER_ENABLED must be true when SOURCE_ADAPTERS includes teams');
  });

  it('should refuse to start when slack is listed and the job ledger is off', () => {
    expect(() => loadConfig({ ...BASE, ...SLACK_ON, JOB_LEDGER_ENABLED: 'false' })).toThrow('Fix: npm run factory -- config set JOB_LEDGER_ENABLED=true');
  });

  it('should allow no tenant when CHAT_ALLOWED_TENANTS is not set', () => {
    expect(loadConfig(BASE).CHAT_ALLOWED_TENANTS).toEqual([]);
  });

  it('should start when teams has its token, a tenant and the delivery-id store', () => {
    expect(loadConfig({ ...BASE, ...TEAMS_ON }).CHAT_ALLOWED_TENANTS).toEqual(['a1b2c3d4-0000-4000-8000-000000000001']);
  });

  it('should start when slack has its secret, a workspace and the delivery-id store', () => {
    expect(loadConfig({ ...BASE, ...SLACK_ON }).CHAT_ALLOWED_WORKSPACES).toEqual(['T0ACME001']);
  });

  it('should reject a workspace id when it is not shaped like one', () => {
    expect(() => loadConfig({ ...BASE, ...SLACK_ON, CHAT_ALLOWED_WORKSPACES: 'acme' })).toThrow('each entry must be a workspace id');
  });

  it('should require a token when the ticket adapter is github-issues', () => {
    expect(() => loadConfig({ ...BASE, TICKET_ADAPTER: 'github-issues' })).toThrow('TICKET_TOKEN is required when TICKET_ADAPTER=github-issues');
  });

  it('should require the tracker address when the ticket adapter needs one', () => {
    expect(() => loadConfig({ ...BASE, TICKET_ADAPTER: 'jira', TICKET_TOKEN: 'sample-token-value' })).toThrow('TICKET_URL is required when TICKET_ADAPTER=jira');
  });

  it('should take the boards address from VCS_ORG_URL when TICKET_URL is unset', () => {
    expect(() => loadConfig({ ...BASE, TICKET_ADAPTER: 'azure-devops-boards', TICKET_TOKEN: 'sample-token-value', VCS_ORG_URL: 'https://boards.example.test/acme' })).not.toThrow();
  });

  it('should reject VCS_ORG_URL as the boards address when it is not https', () => {
    expect(() => loadConfig({ ...BASE, TICKET_ADAPTER: 'azure-devops-boards', TICKET_TOKEN: 'sample-token-value', VCS_ORG_URL: 'http://boards.example.test/acme' })).toThrow('VCS_ORG_URL must start with https://');
  });

  it('should reject a tracker address that is not https', () => {
    expect(() => loadConfig({ ...BASE, TICKET_URL: 'http://tracker.acme.example' })).toThrow(/TICKET_URL/);
  });

  it('should keep write-back off when TICKET_WRITE_BACK is not set', () => {
    expect(loadConfig(BASE).TICKET_WRITE_BACK).toBe('off');
  });

  it('should reject a value other than off or on when TICKET_WRITE_BACK is misspelt', () => {
    expect(() => loadConfig({ ...BASE, TICKET_WRITE_BACK: 'yes' })).toThrow(/TICKET_WRITE_BACK/);
  });

  it('should reject a zero dedupe window when DEDUPE_WINDOW_MINUTES is 0', () => {
    expect(() => loadConfig({ ...BASE, DEDUPE_WINDOW_MINUTES: '0' })).toThrow(/DEDUPE_WINDOW_MINUTES/);
  });
});

describe('loadConfig risk-capture settings', () => {
  it('should keep risk capture off and allow no project when nothing is set', () => {
    const config = loadConfig(BASE);

    expect(config.RISK_TAXONOMY_PATH).toBeUndefined();
    expect(config).toMatchObject({ RISK_PROJECTS: [], RISK_RETENTION_DAYS: 30, RISK_MIN_SCORE: 1 });
  });

  it('should split the allow-list when RISK_PROJECTS holds several names', () => {
    expect(loadConfig({ ...BASE, RISK_PROJECTS: 'acme-widgets, harbour-lights' }).RISK_PROJECTS).toEqual(['acme-widgets', 'harbour-lights']);
  });

  it('should reject a path-like project when RISK_PROJECTS holds one', () => {
    expect(() => loadConfig({ ...BASE, RISK_PROJECTS: '../etc' })).toThrow(/RISK_PROJECTS/);
  });

  it('should reject zero when RISK_RETENTION_DAYS would turn the purge off', () => {
    expect(() => loadConfig({ ...BASE, RISK_RETENTION_DAYS: '0' })).toThrow(/RISK_RETENTION_DAYS/);
  });
});

describe('loadConfig persona and hook settings', () => {
  it('should leave personas unenforced and no hook enabled when nothing is set', () => {
    const config = loadConfig(BASE);

    expect(config.PERSONAS_DIR).toBeUndefined();
    expect(config).toMatchObject({ HOOKS_ENABLED: [], HOOK_PROTECTED_PATHS: [] });
  });

  it('should split the hook list and globs when both are set', () => {
    expect(loadConfig({ ...BASE, HOOKS_ENABLED: 'protected-paths', HOOK_PROTECTED_PATHS: 'infra/**, .github/**' })).toMatchObject({ HOOKS_ENABLED: ['protected-paths'], HOOK_PROTECTED_PATHS: ['infra/**', '.github/**'] });
  });

  it('should reject an unknown hook id when HOOKS_ENABLED is misspelt', () => {
    expect(() => loadConfig({ ...BASE, HOOKS_ENABLED: 'protected-path' })).toThrow(/HOOKS_ENABLED/);
  });

  it('should require globs when the protected-paths hook is enabled without any', () => {
    expect(() => loadConfig({ ...BASE, HOOKS_ENABLED: 'protected-paths' })).toThrow('HOOK_PROTECTED_PATHS is required when HOOKS_ENABLED includes protected-paths');
  });

  it('should reject a glob the prefix hook cannot honour when HOOK_PROTECTED_PATHS uses a mid-path wildcard', () => {
    expect(() => loadConfig({ ...BASE, HOOK_PROTECTED_PATHS: 'src/**/secret.ts' })).toThrow('HOOK_PROTECTED_PATHS: only "dir/**" or a plain path is supported, not src/**/secret.ts');
  });

  it('should reject a project persona folder when PERSONAS_DIR is unset', () => {
    expect(() => loadConfig({ ...BASE, PERSONAS_PROJECT_DIR: './my-personas' })).toThrow('PERSONAS_PROJECT_DIR needs PERSONAS_DIR');
  });
});

describe('protectedPathPrefix', () => {
  it('should return the folder prefix when the glob is dir/**', () => {
    expect(protectedPathPrefix('infra/**')).toBe('infra/');
  });

  it('should return the path itself when the glob has no wildcard', () => {
    expect(protectedPathPrefix('Dockerfile')).toBe('Dockerfile');
  });

  it('should return undefined when the wildcard is not a trailing /**', () => {
    expect(protectedPathPrefix('**/*.pem')).toBeUndefined();
  });
});

describe('loadConfig circuit breaker and cost settings', () => {
  it('should keep the breaker off and default cost tracking to the shipped sample pricing when neither is set', () => {
    const config = loadConfig(BASE);

    expect(config).toMatchObject({ CIRCUIT_FAILURE_THRESHOLD: 0, CIRCUIT_COOLDOWN_SECONDS: 60, COST_PRICING_PATH: path.join(FACTORY_CHECKOUT_PATH, 'examples', 'cost', 'pricing.example.json') });
  });

  it('should read the threshold and cooldown when both are set', () => {
    expect(loadConfig({ ...BASE, CIRCUIT_FAILURE_THRESHOLD: '3', CIRCUIT_COOLDOWN_SECONDS: '120' })).toMatchObject({ CIRCUIT_FAILURE_THRESHOLD: 3, CIRCUIT_COOLDOWN_SECONDS: 120 });
  });

  it('should reject a negative threshold when CIRCUIT_FAILURE_THRESHOLD is below zero', () => {
    expect(() => loadConfig({ ...BASE, CIRCUIT_FAILURE_THRESHOLD: '-1' })).toThrow(/CIRCUIT_FAILURE_THRESHOLD/);
  });

  it('should default to the shipped sample pricing when COST_PRICING_PATH is blank', () => {
    expect(loadConfig({ ...BASE, COST_PRICING_PATH: '' }).COST_PRICING_PATH).toBe(path.join(FACTORY_CHECKOUT_PATH, 'examples', 'cost', 'pricing.example.json'));
  });

  it('should turn cost tracking off when COST_PRICING_PATH is "none"', () => {
    expect(loadConfig({ ...BASE, COST_PRICING_PATH: 'none' }).COST_PRICING_PATH).toBeUndefined();
  });

  it('should keep a real pricing path as given when COST_PRICING_PATH is set', () => {
    expect(loadConfig({ ...BASE, COST_PRICING_PATH: './real-prices.json' }).COST_PRICING_PATH).toBe('./real-prices.json');
  });
});

describe('loadConfig intake durability settings', () => {
  it('should keep the ledger on by default, and delivery-id dedupe, rate limit and age check off when none is set', () => {
    expect(loadConfig(BASE)).toMatchObject({ JOB_LEDGER_ENABLED: true, JOB_LEDGER_RETENTION_DAYS: 30, DELIVERY_ID_TTL_MINUTES: 0, WEBHOOK_RATE_LIMIT_PER_MINUTE: 0, WEBHOOK_MAX_AGE_SECONDS: 0 });
  });

  it('should read each setting when all are set', () => {
    const config = loadConfig({ ...BASE, JOB_LEDGER_ENABLED: 'false', DELIVERY_ID_TTL_MINUTES: '60', WEBHOOK_RATE_LIMIT_PER_MINUTE: '30', WEBHOOK_MAX_AGE_SECONDS: '300' });

    expect(config).toMatchObject({ JOB_LEDGER_ENABLED: false, DELIVERY_ID_TTL_MINUTES: 60, WEBHOOK_RATE_LIMIT_PER_MINUTE: 30, WEBHOOK_MAX_AGE_SECONDS: 300 });
  });

  it('should purge the ledger every 6 hours when JOB_LEDGER_PURGE_HOURS is unset', () => {
    expect(loadConfig(BASE).JOB_LEDGER_PURGE_HOURS).toBe(6);
  });

  it('should read 0 as startup only when JOB_LEDGER_PURGE_HOURS is 0', () => {
    expect(loadConfig({ ...BASE, JOB_LEDGER_PURGE_HOURS: '0' }).JOB_LEDGER_PURGE_HOURS).toBe(0);
  });

  it('should reject a gap longer than a week when JOB_LEDGER_PURGE_HOURS is 169', () => {
    expect(() => loadConfig({ ...BASE, JOB_LEDGER_PURGE_HOURS: '169' })).toThrow(/JOB_LEDGER_PURGE_HOURS/);
  });

  it('should leave the improvement report timer off when IMPROVE_PROPOSE_HOURS is unset', () => {
    expect(loadConfig(BASE)).toMatchObject({ IMPROVE_PROPOSE_HOURS: 0, IMPROVE_PROPOSE_OPEN_PR: false });
  });

  it('should reject a gap longer than a week when IMPROVE_PROPOSE_HOURS is 169', () => {
    expect(() => loadConfig({ ...BASE, IMPROVE_PROPOSE_HOURS: '169' })).toThrow(/IMPROVE_PROPOSE_HOURS/);
  });

  it('should leave the model step of the improvement report off when IMPROVE_CLASSIFY_MAX_RUNS is unset', () => {
    expect(loadConfig(BASE).IMPROVE_CLASSIFY_MAX_RUNS).toBe(0);
  });

  it('should reject more than 50 runs per report when IMPROVE_CLASSIFY_MAX_RUNS is 51', () => {
    expect(() => loadConfig({ ...BASE, IMPROVE_CLASSIFY_MAX_RUNS: '51' })).toThrow(/IMPROVE_CLASSIFY_MAX_RUNS/);
  });

  it('should keep the model labels out of proposals when IMPROVE_CLASSIFY_OPEN_PR is unset', () => {
    expect(loadConfig(BASE).IMPROVE_CLASSIFY_OPEN_PR).toBe(false);
  });

  it('should let the model labels count when IMPROVE_CLASSIFY_OPEN_PR is true', () => {
    expect(loadConfig({ ...BASE, IMPROVE_CLASSIFY_OPEN_PR: 'true' }).IMPROVE_CLASSIFY_OPEN_PR).toBe(true);
  });

  it('should reject IMPROVE_CLASSIFY_OPEN_PR when it is not a yes or no', () => {
    expect(() => loadConfig({ ...BASE, IMPROVE_CLASSIFY_OPEN_PR: 'maybe' })).toThrow(/IMPROVE_CLASSIFY_OPEN_PR/);
  });

  it('should propose no persona or workflow changes when IMPROVE_PROPOSE_TARGETS is unset', () => {
    expect(loadConfig(BASE).IMPROVE_PROPOSE_TARGETS).toEqual([]);
  });

  it('should read both targets when IMPROVE_PROPOSE_TARGETS is personas,workflows', () => {
    expect(loadConfig({ ...BASE, IMPROVE_PROPOSE_TARGETS: 'personas, workflows' }).IMPROVE_PROPOSE_TARGETS).toEqual(['personas', 'workflows']);
  });

  it('should reject IMPROVE_PROPOSE_TARGETS when it names an unknown target', () => {
    expect(() => loadConfig({ ...BASE, IMPROVE_PROPOSE_TARGETS: 'personas,gates' })).toThrow(/IMPROVE_PROPOSE_TARGETS/);
  });

  it('should refuse IMPROVE_PROPOSE_OPEN_PR when the timer is on and VCS_PROVIDER is none', () => {
    expect(() => loadConfig({ ...BASE, IMPROVE_PROPOSE_HOURS: '24', IMPROVE_PROPOSE_OPEN_PR: 'true', VCS_PROVIDER: 'none' })).toThrow(/VCS_PROVIDER must name a code host when IMPROVE_PROPOSE_OPEN_PR=true/);
  });

  it('should treat a blank ledger flag as on (the default) when JOB_LEDGER_ENABLED is empty', () => {
    expect(loadConfig({ ...BASE, JOB_LEDGER_ENABLED: '' }).JOB_LEDGER_ENABLED).toBe(true);
  });

  it('should reject a word that is not a boolean when JOB_LEDGER_ENABLED is misspelt', () => {
    expect(() => loadConfig({ ...BASE, JOB_LEDGER_ENABLED: 'yes please' })).toThrow(/JOB_LEDGER_ENABLED/);
  });

  it('should reject a negative limit when WEBHOOK_RATE_LIMIT_PER_MINUTE is below zero', () => {
    expect(() => loadConfig({ ...BASE, WEBHOOK_RATE_LIMIT_PER_MINUTE: '-1' })).toThrow(/WEBHOOK_RATE_LIMIT_PER_MINUTE/);
  });
});

describe('loadConfig agent run safety settings', () => {
  it('should keep the agent idle limit and the no-progress stop off when neither is set', () => {
    expect(loadConfig(BASE)).toMatchObject({ AGENT_IDLE_TIMEOUT_MS: 0, HEAL_STOP_ON_NO_PROGRESS: false });
  });

  it('should read both settings when both are set', () => {
    expect(loadConfig({ ...BASE, AGENT_IDLE_TIMEOUT_MS: '600000', HEAL_STOP_ON_NO_PROGRESS: 'true' })).toMatchObject({ AGENT_IDLE_TIMEOUT_MS: 600000, HEAL_STOP_ON_NO_PROGRESS: true });
  });

  it('should reject a negative limit when AGENT_IDLE_TIMEOUT_MS is below zero', () => {
    expect(() => loadConfig({ ...BASE, AGENT_IDLE_TIMEOUT_MS: '-1' })).toThrow(/AGENT_IDLE_TIMEOUT_MS/);
  });
});

describe('loadConfig review settings', () => {
  it('should keep the score-based review and no panel when nothing is set', () => {
    expect(loadConfig(BASE)).toMatchObject({ REVIEWER_ADAPTER: 'decision-score', REVIEW_PANEL: [] });
  });

  it('should read the panel when persona-agent review and personas are set', () => {
    expect(loadConfig({ ...BASE, REVIEWER_ADAPTER: 'persona-agent', PERSONAS_DIR: './personas', REVIEW_PANEL: 'reviewer, code-reviewer' })).toMatchObject({ REVIEWER_ADAPTER: 'persona-agent', REVIEW_PANEL: ['reviewer', 'code-reviewer'] });
  });

  it('should accept the verifier in the review panel', () => {
    expect(loadConfig({ ...BASE, REVIEWER_ADAPTER: 'persona-agent', PERSONAS_DIR: './personas', REVIEW_PANEL: 'reviewer,verifier' }).REVIEW_PANEL).toEqual(['reviewer', 'verifier']);
  });

  it('should refuse persona-agent review when personas are not enforced', () => {
    expect(() => loadConfig({ ...BASE, REVIEWER_ADAPTER: 'persona-agent' })).toThrow(/needs PERSONAS_DIR/);
  });

  it('should refuse a panel when the adapter is the score gate', () => {
    expect(() => loadConfig({ ...BASE, REVIEW_PANEL: 'reviewer' })).toThrow(/REVIEW_PANEL needs REVIEWER_ADAPTER=persona-agent/);
  });

  it('should refuse a persona that is not a reviewer', () => {
    expect(() => loadConfig({ ...BASE, REVIEWER_ADAPTER: 'persona-agent', PERSONAS_DIR: './personas', REVIEW_PANEL: 'coder' })).toThrow(/REVIEW_PANEL/);
  });

  it('should refuse the same reviewer twice', () => {
    expect(() => loadConfig({ ...BASE, REVIEWER_ADAPTER: 'persona-agent', PERSONAS_DIR: './personas', REVIEW_PANEL: 'reviewer,reviewer' })).toThrow(/same reviewer twice/);
  });
});

describe('loadConfig scorer settings', () => {
  it('should leave the scorers off and grade every run at 0.5 when nothing is set', () => {
    const config = loadConfig(BASE);

    expect({ enabled: config.SCORERS_ENABLED, rate: config.SCORERS_SAMPLE_RATE, threshold: config.SCORERS_THRESHOLD }).toEqual({ enabled: [], rate: 1, threshold: 0.5 });
  });

  it('should refuse a scorer that does not exist', () => {
    expect(() => loadConfig({ ...BASE, SCORERS_ENABLED: 'vibes' })).toThrow(/SCORERS_ENABLED/);
  });

  it('should refuse the same scorer twice', () => {
    expect(() => loadConfig({ ...BASE, SCORERS_ENABLED: 'change-size,change-size' })).toThrow(/same scorer twice/);
  });

  it('should refuse a sample rate above 1', () => {
    expect(() => loadConfig({ ...BASE, SCORERS_SAMPLE_RATE: '1.5' })).toThrow(/SCORERS_SAMPLE_RATE/);
  });
});

describe('loadConfig change risk setting', () => {
  it('should keep the measure off when nothing is set', () => {
    expect(loadConfig(BASE).CHANGE_RISK_MODE).toBe('off');
  });

  it('should read hold when it is set', () => {
    expect(loadConfig({ ...BASE, CHANGE_RISK_MODE: 'hold' }).CHANGE_RISK_MODE).toBe('hold');
  });

  it('should refuse a mode that does not exist', () => {
    expect(() => loadConfig({ ...BASE, CHANGE_RISK_MODE: 'block' })).toThrow(/CHANGE_RISK_MODE/);
  });
});

describe('loadConfig prepare settings', () => {
  it('should have no prepare commands and a fifteen minute limit when nothing is set', () => {
    expect(loadConfig(BASE)).toMatchObject({ PREPARE_COMMANDS: '', PREPARE_TIMEOUT_MS: 900000 });
  });

  it('should check the baseline by default and let it be turned off', () => {
    expect([loadConfig(BASE).BASELINE_CHECK, loadConfig({ ...BASE, BASELINE_CHECK: 'false' }).BASELINE_CHECK]).toEqual([true, false]);
  });

  it('should read the commands and the limit when both are set', () => {
    expect(loadConfig({ ...BASE, PREPARE_COMMANDS: 'npm ci', PREPARE_TIMEOUT_MS: '60000' })).toMatchObject({ PREPARE_COMMANDS: 'npm ci', PREPARE_TIMEOUT_MS: 60000 });
  });

  it('should refuse a limit of zero', () => {
    expect(() => loadConfig({ ...BASE, PREPARE_TIMEOUT_MS: '0' })).toThrow(/PREPARE_TIMEOUT_MS/);
  });
});

describe('loadConfig per-role runner settings', () => {
  it('should leave every role unset when nothing is set', () => {
    const config = loadConfig(BASE);

    expect([config.AGENT_RUNNER_IMPLEMENT, config.AGENT_RUNNER_REPAIR, config.AGENT_RUNNER_REVIEW]).toEqual([undefined, undefined, undefined]);
  });

  it('should read a role runner when one is set', () => {
    expect(loadConfig({ ...BASE, AGENT_RUNNER_REVIEW: 'claude-code' }).AGENT_RUNNER_REVIEW).toBe('claude-code');
  });

  it('should treat a blank role setting as unset', () => {
    expect(loadConfig({ ...BASE, AGENT_RUNNER_REVIEW: '' }).AGENT_RUNNER_REVIEW).toBeUndefined();
  });

  it('should refuse a runner that does not exist', () => {
    expect(() => loadConfig({ ...BASE, AGENT_RUNNER_REPAIR: 'magic' })).toThrow(/AGENT_RUNNER_REPAIR/);
  });

  it('should refuse a scripted role when no script folder is set', () => {
    expect(() => loadConfig({ ...BASE, AGENT_RUNNER_IMPLEMENT: 'scripted' })).toThrow(/AGENT_RUNNER_IMPLEMENT: scripted needs AGENT_RUNNER_SCRIPT_DIR/);
  });
});

describe('loadConfig reviewer re-ask setting', () => {
  it('should ask once when nothing is set', () => {
    expect(loadConfig(BASE).REVIEW_MAX_REASKS).toBe(0);
  });

  it('should read two when it is set to two', () => {
    expect(loadConfig({ ...BASE, REVIEW_MAX_REASKS: '2' }).REVIEW_MAX_REASKS).toBe(2);
  });

  it('should refuse more than two', () => {
    expect(() => loadConfig({ ...BASE, REVIEW_MAX_REASKS: '3' })).toThrow(/REVIEW_MAX_REASKS/);
  });
});

describe('loadConfig AGENT_RESOURCES', () => {
  it('should send no files by default', () => {
    expect(loadConfig(BASE).AGENT_RESOURCES).toEqual([]);
  });

  it('should read a comma list and drop blanks', () => {
    expect(loadConfig({ ...BASE, AGENT_RESOURCES: 'AGENTS.md, docs/glossary.md,,' }).AGENT_RESOURCES).toEqual(['AGENTS.md', 'docs/glossary.md']);
  });

  it.each(['../x.md', '.env', 'keys/a.pem', '-rf'])('should refuse %j', (value) => {
    expect(() => loadConfig({ ...BASE, AGENT_RESOURCES: `AGENTS.md,${value}` })).toThrow(/AGENT_RESOURCES/);
  });
});

describe('loadConfig self-improvement', () => {
  it('should refuse the agent scanner when personas are off, because nothing would stop it editing files', () => {
    expect(() => loadConfig({ ...BASE, SCAN_ADAPTERS: 'agent' })).toThrow('SCAN_ADAPTERS=agent needs PERSONAS_DIR');
  });

  it('should default to draft mode', () => {
    expect(loadConfig(BASE).SELF_IMPROVE_MODE).toBe('draft');
  });

  it('should refuse a mode that is not draft or auto', () => {
    expect(() => loadConfig({ ...BASE, SELF_IMPROVE_MODE: 'yolo' })).toThrow(ConfigError);
  });
});

describe('loadConfig COST_LIMIT', () => {
  it('should have no limit and a monthly period when neither is set', () => {
    const config = loadConfig(BASE);
    expect({ limit: config.COST_LIMIT, period: config.COST_LIMIT_PERIOD }).toEqual({ limit: undefined, period: 'month' });
  });

  it('should read a plain amount and a period when both are set', () => {
    const config = loadConfig({ ...BASE, COST_LIMIT: '12.50', COST_LIMIT_PERIOD: 'week' });
    expect({ limit: config.COST_LIMIT, period: config.COST_LIMIT_PERIOD }).toEqual({ limit: 12.5, period: 'week' });
  });

  it.each(['0', '-5', 'ten', '1e3', '$20'])('should refuse %j as a spending limit', (value) => {
    expect(() => loadConfig({ ...BASE, COST_LIMIT: value })).toThrow(ConfigError);
  });

  it('should refuse a limit when cost tracking is turned off', () => {
    expect(() => loadConfig({ ...BASE, COST_LIMIT: '10', COST_PRICING_PATH: 'none' })).toThrow('COST_LIMIT needs cost tracking: COST_PRICING_PATH must not be none');
  });
});

describe('loadConfig COMMIT_AUTHOR', () => {
  it('should keep the factory identity when neither setting is given', () => {
    const config = loadConfig(BASE);
    expect({ name: config.COMMIT_AUTHOR_NAME, email: config.COMMIT_AUTHOR_EMAIL }).toEqual({ name: 'AI Software Factory', email: 'factory@users.noreply.local' });
  });

  it('should use the given identity when both settings are set', () => {
    const config = loadConfig({ ...BASE, COMMIT_AUTHOR_NAME: 'Acme Bot', COMMIT_AUTHOR_EMAIL: 'bot@acme.example' });
    expect({ name: config.COMMIT_AUTHOR_NAME, email: config.COMMIT_AUTHOR_EMAIL }).toEqual({ name: 'Acme Bot', email: 'bot@acme.example' });
  });

  it.each(['', 'Evil <x@y.z>', 'line\nbreak'])('should refuse %j as a commit author name', (value) => {
    expect(() => loadConfig({ ...BASE, COMMIT_AUTHOR_NAME: value })).toThrow(ConfigError);
  });

  it.each(['not-an-email', 'a b@c.d', '<a@b.c>', ''])('should refuse %j as a commit author email', (value) => {
    expect(() => loadConfig({ ...BASE, COMMIT_AUTHOR_EMAIL: value })).toThrow(ConfigError);
  });
});

describe('loadConfig BASE_BRANCH', () => {
  it.each(['--evil', '-x', 'feature/..', 'a b', 'main;rm'])('should refuse %s because git could read it as an option or a path trick', (value) => {
    expect(() => loadConfig({ ...BASE, BASE_BRANCH: value })).toThrow(ConfigError);
  });

  it.each(['main', 'release/1.2', 'feature_x.y-z'])('should accept %s as a plain branch name', (value) => {
    expect(loadConfig({ ...BASE, BASE_BRANCH: value }).BASE_BRANCH).toBe(value);
  });
});

describe('loadConfig scan settings', () => {
  const ON = { ...BASE, SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'command', SCAN_COMMAND: 'npx stryker' };

  it('should leave scans off with a dry run and a cap of 3 when nothing is set', () => {
    expect(pickScan(loadConfig(BASE))).toEqual({ SCAN_ENABLED: false, SCAN_DRY_RUN: true, SCAN_MAX_TICKETS_PER_RUN: 3, SCAN_MIN_SEVERITY: 'low', SCAN_ADAPTERS: [] });
  });

  it('should accept scans on with a command', () => {
    expect(loadConfig(ON).SCAN_ENABLED).toBe(true);
  });

  it('should accept a good schedule', () => {
    expect(loadConfig({ ...ON, SCAN_SCHEDULE: 'testing=weekly,security=daily' }).SCAN_SCHEDULE).toBe('testing=weekly,security=daily');
  });

  it('should refuse a bad schedule even while scans are off, so a typo is found when it is typed', () => {
    expect(() => loadConfig({ ...BASE, SCAN_SCHEDULE: 'testing=yearly' })).toThrow(/SCAN_SCHEDULE/);
  });

  it.each([
    ['the command scanner with no command', { ...BASE, SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'command' }, 'SCAN_COMMAND is required when SCAN_ADAPTERS includes command'],
    ['a real run with no ticket project', { ...ON, SCAN_DRY_RUN: 'false' }, 'SCAN_TICKET_PROJECT is required when SCAN_DRY_RUN=false'],
  ])('should load with scans turned off and say why when %s', (_name, env, expected) => {
    const config = loadConfig(env);

    expect([config.SCAN_ENABLED, config.scansDisabled]).toEqual([false, [expected]]);
  });

  it('should use the agent scanner with the shipped personas when scans are on and no scanner is named', () => {
    const config = loadConfig({ ...BASE, SCAN_ENABLED: 'true' });

    expect([config.SCAN_ENABLED, config.SCAN_ADAPTERS, config.PERSONAS_DIR, config.scansDisabled]).toEqual([true, ['agent'], path.join(FACTORY_CHECKOUT_PATH, 'personas'), []]);
  });

  it('should keep a personas folder a person chose when the agent scanner is the default', () => {
    expect(loadConfig({ ...BASE, SCAN_ENABLED: 'true', PERSONAS_DIR: './my-personas' }).PERSONAS_DIR).toBe('./my-personas');
  });

  it('should leave PERSONAS_DIR unset when scans are off', () => {
    expect(loadConfig(BASE).PERSONAS_DIR).toBeUndefined();
  });

  it('should keep scans on and list no reason when the scan setup is complete', () => {
    const config = loadConfig(ON);

    expect([config.SCAN_ENABLED, config.scansDisabled]).toEqual([true, []]);
  });

  it.each([
    ['scans on with no scanner', { ...BASE, SCAN_ENABLED: 'true' }, 'SCAN_ADAPTERS is required when SCAN_ENABLED=true'],
    ['a real run with no ticket project', { ...ON, SCAN_DRY_RUN: 'false' }, 'SCAN_TICKET_PROJECT is required when SCAN_DRY_RUN=false'],
  ])('should still refuse %s for a scan run started by hand', (_name, env, expected) => {
    expect(() => loadScanConfig(env)).toThrow(expected);
  });

  it('should accept a real run once there is a ticket project', () => {
    expect(loadConfig({ ...ON, SCAN_DRY_RUN: 'false', SCAN_TICKET_PROJECT: 'SHOP' }).SCAN_DRY_RUN).toBe(false);
  });

  it.each(['0', '51', 'many'])('should refuse %s tickets per run', (value) => {
    expect(() => loadConfig({ ...BASE, SCAN_MAX_TICKETS_PER_RUN: value })).toThrow(/SCAN_MAX_TICKETS_PER_RUN/);
  });

  it('should refuse a scanner id that does not exist', () => {
    expect(() => loadConfig({ ...BASE, SCAN_ADAPTERS: 'magic' })).toThrow(/SCAN_ADAPTERS/);
  });
});

describe('loadScanConfig', () => {
  it('should load without a webhook secret', () => {
    expect(loadScanConfig({ SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'command', SCAN_COMMAND: 'x' }).SCAN_COMMAND).toBe('x');
  });

  it('should refuse a real run with no ticket project', () => {
    expect(() => loadScanConfig({ SCAN_ENABLED: 'true', SCAN_ADAPTERS: 'command', SCAN_COMMAND: 'x', SCAN_DRY_RUN: 'false' })).toThrow(ConfigError);
  });
});

function pickScan(config: ReturnType<typeof loadConfig>) {
  return { SCAN_ENABLED: config.SCAN_ENABLED, SCAN_DRY_RUN: config.SCAN_DRY_RUN, SCAN_MAX_TICKETS_PER_RUN: config.SCAN_MAX_TICKETS_PER_RUN, SCAN_MIN_SEVERITY: config.SCAN_MIN_SEVERITY, SCAN_ADAPTERS: config.SCAN_ADAPTERS };
}

describe('VERIFY_COMMANDS default', () => {
  it('should run lint first, and skip it when the project has no lint script, when nothing is set', () => {
    expect(loadConfig(BASE).VERIFY_COMMANDS).toBe('npm run --if-present lint;npm test;npm run build');
  });

  it('should split the default into three commands run without a shell', () => {
    expect(parseVerifyCommands(loadConfig(BASE).VERIFY_COMMANDS)).toEqual([['npm', 'run', '--if-present', 'lint'], ['npm', 'test'], ['npm', 'run', 'build']]);
  });
});

describe('OpenTelemetry export settings', () => {
  it('should be off, with no endpoint and no headers, by default', () => {
    const config = loadConfig(BASE);

    expect(config.OTEL_EXPORT_ENABLED).toBe(false);
    expect(config.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(config.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
    expect(config.OTEL_EXPORTER_OTLP_TIMEOUT).toBe(10_000);
  });

  it('should turn on only for the lower-case word true, and read false, blank and unset as off', () => {
    expect(loadConfig({ ...BASE, OTEL_EXPORT_ENABLED: 'true' }).OTEL_EXPORT_ENABLED).toBe(true);
    expect(loadConfig({ ...BASE, OTEL_EXPORT_ENABLED: 'false' }).OTEL_EXPORT_ENABLED).toBe(false);
    expect(loadConfig({ ...BASE, OTEL_EXPORT_ENABLED: '' }).OTEL_EXPORT_ENABLED).toBe(false);
    expect(loadConfig({ ...BASE, OTEL_EXPORT_ENABLED: '  ' }).OTEL_EXPORT_ENABLED).toBe(false);
  });

  it.each(['TRUE', 'True', '1', 'yes', 'on', 'enabled', 'maybe', '0', 'FALSE'])('should reject %s instead of reading it as a switch', (value) => {
    expect(() => loadConfig({ ...BASE, OTEL_EXPORT_ENABLED: value })).toThrow(ConfigError);
  });

  it.each(['http://collector.example:4318/?key=abc', 'http://collector.example:4318/v1?x=1', 'http://collector.example:4318/#frag', 'http://collector.example:4318?'])('should reject an endpoint with a query or fragment: %s', (endpoint) => {
    expect(() => loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint })).toThrow(ConfigError);
  });

  it('should reject a header value that fetch cannot send, without printing it', () => {
    let message = '';
    try {
      loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_HEADERS: 'x-team=%C4%80' });
    } catch (error) {
      message = String(error);
    }

    expect(message).toContain('OTEL_EXPORTER_OTLP_HEADERS');
    expect(message).not.toContain('%C4%80');
    expect(message).not.toContain('Ā');
  });

  it('should read an http or https endpoint and treat blank as unset', () => {
    expect(loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://collector.example:4318' }).OTEL_EXPORTER_OTLP_ENDPOINT).toBe('http://collector.example:4318');
    expect(loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_ENDPOINT: '' }).OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
  });

  it.each(['not a url', 'ftp://collector.example', 'https://user:pass@collector.example'])('should reject the endpoint %s', (endpoint) => {
    expect(() => loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint })).toThrow(ConfigError);
  });

  it('should reject malformed headers without printing the value', () => {
    const secret = 'sk-invented-value';
    let message = '';
    try {
      loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_HEADERS: `no-equals-sign-${secret}` });
    } catch (error) {
      message = String(error);
    }

    expect(message).toContain('OTEL_EXPORTER_OTLP_HEADERS');
    expect(message).not.toContain(secret);
  });

  it('should accept name=value headers and reject a timeout outside 100 to 60000', () => {
    expect(loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_HEADERS: 'x-team=a,x-other=b' }).OTEL_EXPORTER_OTLP_HEADERS).toBe('x-team=a,x-other=b');
    expect(() => loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_TIMEOUT: '50' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...BASE, OTEL_EXPORTER_OTLP_TIMEOUT: '600000' })).toThrow(ConfigError);
  });
});

describe('AEEP pull-request gateway switch', () => {
  it('should default to off', () => {
    expect(loadConfig(BASE).AEEP_PR_GATEWAY_ENABLED).toBe(false);
  });

  it('should turn on only when set to true and reject a nonsense value', () => {
    expect(loadConfig({ ...BASE, AEEP_PR_GATEWAY_ENABLED: 'true' }).AEEP_PR_GATEWAY_ENABLED).toBe(true);
    expect(() => loadConfig({ ...BASE, AEEP_PR_GATEWAY_ENABLED: 'maybe' })).toThrow(ConfigError);
  });
});

describe('AEEP operator token', () => {
  it('should be unset by default and when blank or none', () => {
    expect(loadConfig(BASE).AEEP_OPERATOR_TOKEN).toBeUndefined();
    expect(loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'none' }).AEEP_OPERATOR_TOKEN).toBeUndefined();
  });

  it('should reject a short token and one equal to another token', () => {
    expect(() => loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'short' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...BASE, GATE_APPROVE_TOKEN: 'test-operator-00001', AEEP_OPERATOR_TOKEN: 'test-operator-00001' })).toThrow('AEEP_OPERATOR_TOKEN must differ');
    expect(loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'test-operator-00002' }).AEEP_OPERATOR_TOKEN).toBe('test-operator-00002');
  });

  it('should reject a token with whitespace inside it, which the bearer header cannot carry', () => {
    expect(() => loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'operator passphrase 123' })).toThrow('AEEP_OPERATOR_TOKEN');
    expect(() => loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'operator-token\t00003' })).toThrow('AEEP_OPERATOR_TOKEN');
    expect(loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: '   ' }).AEEP_OPERATOR_TOKEN).toBeUndefined();
    expect(loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: '  test-operator-00004  ' }).AEEP_OPERATOR_TOKEN).toBe('test-operator-00004');
  });

  it('should accept 1017 characters and reject 1018, so "Bearer " and the token fit the 1024-character header limit', () => {
    expect(loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'a'.repeat(1017) }).AEEP_OPERATOR_TOKEN).toBe('a'.repeat(1017));
    expect(() => loadConfig({ ...BASE, AEEP_OPERATOR_TOKEN: 'a'.repeat(1018) })).toThrow('AEEP_OPERATOR_TOKEN');
  });
});

describe('AEEP gateway author id', () => {
  it('should be unset by default and when empty', () => {
    expect(loadConfig(BASE).AEEP_GATEWAY_AUTHOR_ID).toBeUndefined();
    expect(loadConfig({ ...BASE, AEEP_GATEWAY_AUTHOR_ID: '' }).AEEP_GATEWAY_AUTHOR_ID).toBeUndefined();
  });

  it('should read a whole number', () => {
    expect(loadConfig({ ...BASE, AEEP_GATEWAY_AUTHOR_ID: '9001' }).AEEP_GATEWAY_AUTHOR_ID).toBe(9001);
  });

  it.each(['0', '-1', '12.5', 'bot', '1e3', '9999999999999999'])('should reject %s', (value) => {
    expect(() => loadConfig({ ...BASE, AEEP_GATEWAY_AUTHOR_ID: value })).toThrow(ConfigError);
  });
});
