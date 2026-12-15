import type { Config } from '../config/env';
import type { AgentCommandRunner } from './agent/stream-command';
import type { Logger } from '../logging/logger';
import type { AgentRole, AgentRunnerPort } from '../ports/agent-runner';
import { decisionChain, type DecisionPort } from '../ports/decision';
import { modelChain, tiered, type ModelPort, type ModelTier, type TieredModels } from '../ports/model';
import { createClaudeCodeRunner, createCodexRunner, createHermesRunner, createScionRunner, createScriptedRunner, type AgentRunnerSettings } from './agent/runners';
import { withDecisionBreaker } from './decision/circuit-breaker';
import { createJevAdapter } from './decision/jev';
import { createKeywordAdapter } from './decision/keyword';
import { createLocalModelDecisionAdapter } from './decision/local-model';
import { createMicrosoftDecisionAdapter } from './decision/microsoft-decision';
import { ANTHROPIC_DEFAULT_URL, createAnthropicAdapter } from './model/anthropic';
import { CircuitBreaker, withModelBreaker, type CircuitLogger } from './model/circuit-breaker';
import { createFakeModelAdapter } from './model/fake';
import { createOpenAiCompatibleAdapter, LITELLM_DEFAULT_URL, OLLAMA_DEFAULT_URL } from './model/openai-compatible';

/** Builds one model adapter for a tier. Presets only differ in default URL and whether a key is required. */
export function buildModel(provider: string, tier: Config['models'][ModelTier]): ModelPort {
  if (provider === 'fake') return createFakeModelAdapter();
  if (provider === 'anthropic') return createAnthropicAdapter({ baseUrl: tier.url ?? ANTHROPIC_DEFAULT_URL, apiKey: tier.apiKey, model: tier.model, timeoutMs: tier.timeoutMs });
  if (provider === 'ollama') return createOpenAiCompatibleAdapter({ id: 'ollama', baseUrl: tier.url ?? OLLAMA_DEFAULT_URL, apiKey: tier.apiKey, model: tier.model, timeoutMs: tier.timeoutMs, requireKey: false });
  if (provider === 'litellm') return createOpenAiCompatibleAdapter({ id: 'litellm', baseUrl: tier.url ?? LITELLM_DEFAULT_URL, apiKey: tier.apiKey, model: tier.model, timeoutMs: tier.timeoutMs, requireKey: false });
  if (provider === 'openai-compatible') {
    if (!tier.url) throw new Error('openai-compatible needs MODEL_<TIER>_URL');
    return createOpenAiCompatibleAdapter({ id: 'openai-compatible', baseUrl: tier.url, apiKey: tier.apiKey, model: tier.model, timeoutMs: tier.timeoutMs, requireKey: true });
  }
  throw new Error(`unknown model provider ${provider}`);
}

export type BreakerConfig = Pick<Config, 'CIRCUIT_FAILURE_THRESHOLD' | 'CIRCUIT_COOLDOWN_SECONDS'>;

/** Returns undefined when CIRCUIT_FAILURE_THRESHOLD is 0, so links are used exactly as built. */
export function breakerFor(label: string, config: BreakerConfig, logger: CircuitLogger): CircuitBreaker | undefined {
  if (config.CIRCUIT_FAILURE_THRESHOLD === 0) return undefined;
  return new CircuitBreaker(label, { failureThreshold: config.CIRCUIT_FAILURE_THRESHOLD, cooldownMs: config.CIRCUIT_COOLDOWN_SECONDS * 1000 }, logger);
}

/** Breaker state is per tier and provider, held in memory for the life of the process. */
export function buildModels(config: Pick<Config, 'models'> & BreakerConfig, logger: Logger): TieredModels {
  const byTier = (tier: ModelTier): ModelPort => {
    const settings = config.models[tier];
    const ids = settings.chain.length > 0 ? settings.chain : [settings.provider];
    const links = ids.map((id) => {
      const link = buildModel(id, settings);
      const breaker = breakerFor(`model:${tier}:${id}`, config, logger);
      return breaker ? withModelBreaker(link, breaker) : link;
    });
    const onFallback = (from: string, reason: string) => logger.warn({ tier, from, reason }, 'model provider failed; trying next');
    return links.length === 1 && links[0] ? links[0] : modelChain(links, onFallback);
  };
  return tiered({ low: byTier('low'), high: byTier('high') });
}

export function buildDecisionLink(id: string, config: Config, models: TieredModels): DecisionPort {
  if (id === 'keyword') return createKeywordAdapter();
  if (id === 'local-model') return createLocalModelDecisionAdapter(models);
  if (id === 'jev') return createJevAdapter({ url: config.DECISION_URL, apiKey: config.DECISION_API_KEY, model: config.DECISION_MODEL, timeoutMs: config.DECISION_TIMEOUT_MS });
  if (id === 'microsoft-decision') {
    return createMicrosoftDecisionAdapter({
      preset: config.DECISION_PRESET,
      baseUrl: config.DECISION_URL,
      model: config.DECISION_MODEL,
      auth: config.DECISION_AUTH,
      credential: config.DECISION_API_KEY,
      timeoutMs: config.DECISION_TIMEOUT_MS,
    });
  }
  throw new Error(`unknown decision provider ${id}`);
}

/** The keyword adapter always closes the chain and never gets a breaker, so a decision is never left unanswered. */
export function buildDecision(config: Config, models: TieredModels, logger: Logger): DecisionPort {
  const requested = config.DECISION_CHAIN.length > 0 ? config.DECISION_CHAIN : [config.DECISION_PROVIDER];
  const ids = requested.includes('keyword') ? requested : [...requested, 'keyword'];
  const links = ids.map((id) => {
    const link = buildDecisionLink(id, config, models);
    const breaker = id === 'keyword' ? undefined : breakerFor(`decision:${id}`, config, logger);
    return breaker ? withDecisionBreaker(link, breaker) : link;
  });
  if (links.length === 1 && links[0]) return links[0];
  return decisionChain(links, (from, reason) => logger.warn({ from, reason }, 'decision provider failed; trying next'));
}

type RunnerId = Config['AGENT_RUNNER'];

/** One runner for one runner id. AGENT_RUNNER_BIN names the binary of AGENT_RUNNER only; another runner uses its default binary. */
function buildRunnerFor(id: RunnerId, config: Config, runner: AgentCommandRunner): AgentRunnerPort {
  const tierEndpoint = (tier: ModelTier) => {
    const settings = config.models[tier];
    return { provider: settings.provider, url: settings.url ?? OLLAMA_DEFAULT_URL, model: settings.model, apiKey: settings.apiKey };
  };
  const settings: AgentRunnerSettings = {
    bin: id === config.AGENT_RUNNER ? config.AGENT_RUNNER_BIN : undefined,
    timeoutMs: config.AGENT_TIMEOUT_MS,
    tiers: { low: tierEndpoint('low'), high: tierEndpoint('high') },
    hubEndpoint: config.AGENT_HUB_URL,
  };
  if (id === 'claude-code') return createClaudeCodeRunner(settings, runner);
  if (id === 'scion') return createScionRunner(settings, runner);
  if (id === 'hermes') return createHermesRunner(settings, runner);
  if (id === 'scripted') return createScriptedRunner(config.AGENT_RUNNER_SCRIPT_DIR ?? '');
  return createCodexRunner(settings, runner);
}

/** The runner id for each role: the role's own setting, else AGENT_RUNNER. The read-only `plan` role shares the review runner. */
export function runnerIdsByRole(config: Config): Record<AgentRole, RunnerId> {
  return {
    implement: config.AGENT_RUNNER_IMPLEMENT ?? config.AGENT_RUNNER,
    repair: config.AGENT_RUNNER_REPAIR ?? config.AGENT_RUNNER,
    review: config.AGENT_RUNNER_REVIEW ?? config.AGENT_RUNNER,
    plan: config.AGENT_RUNNER_REVIEW ?? config.AGENT_RUNNER,
  };
}

/**
 * With no role setting, this is the one runner AGENT_RUNNER names, as before. With role settings, each distinct
 * runner id is built once and a request goes to the runner for its role. Each runner is given only its own settings,
 * so a key one runner needs is never passed to another.
 */
export function buildAgentRunner(config: Config, runner: AgentCommandRunner): AgentRunnerPort {
  return refusePlanOnUnfencedRunner(runnerIdsByRole(config).plan, buildRoleRunners(config, runner));
}

/** Runners that turn a persona's tool list into their own read-only switch; the others only get the changed-file check. */
const TOOL_LIST_RUNNERS: ReadonlySet<RunnerId> = new Set(['codex', 'claude-code']);

/** A plan run must be read-only, so it is refused on a runner that cannot be held to the planner's tool list. */
export function refusePlanOnUnfencedRunner(planRunner: RunnerId, port: AgentRunnerPort): AgentRunnerPort {
  if (TOOL_LIST_RUNNERS.has(planRunner)) return port;
  return async (request) =>
    request.role === 'plan'
      ? { status: 'failed', retryable: false, reason: `the plan step needs an agent program that can be held to a read-only tool list (codex or claude-code), and ${planRunner} cannot. Fix: npm run factory -- config set AGENT_RUNNER_REVIEW=claude-code (this also moves the reviewer agents)` }
      : port(request);
}

function buildRoleRunners(config: Config, runner: AgentCommandRunner): AgentRunnerPort {
  const ids = runnerIdsByRole(config);
  const distinct = [...new Set(Object.values(ids))];
  const only = distinct.length === 1 ? distinct[0] : undefined;
  if (only !== undefined) return buildRunnerFor(only, config, runner);
  const built = new Map<RunnerId, AgentRunnerPort>(distinct.map((id) => [id, buildRunnerFor(id, config, runner)]));
  return (request) => {
    const target = built.get(ids[request.role ?? 'implement']);
    if (target === undefined) throw new Error(`no runner built for role ${request.role ?? 'implement'}`);
    return target(request);
  };
}
