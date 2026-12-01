import type { AgentUsage } from '../../ports/agent-runner';

/** What an agent's own output says it used; the runner adds the provider it was pointed at. */
export type UsageCounts = Omit<AgentUsage, 'provider' | 'runner'>;

export interface ParsedAgentOutput {
  /** The agent's final text. */
  text: string;
  usage?: UsageCounts;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

/**
 * Reads the single JSON object `claude -p --output-format json` prints. Anything that is not that shape is returned as
 * plain text with no usage, so an older agent version or a failed run still gives its words back.
 */
export function parseClaudeJson(stdout: string): ParsedAgentOutput {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { text: stdout };
  }
  if (typeof raw !== 'object' || raw === null || !('result' in raw) || typeof raw.result !== 'string') return { text: stdout };
  const usage = 'usage' in raw && typeof raw.usage === 'object' && raw.usage !== null ? (raw.usage as Record<string, unknown>) : undefined;
  if (usage === undefined) return { text: raw.result };
  const models = 'modelUsage' in raw && typeof raw.modelUsage === 'object' && raw.modelUsage !== null ? Object.keys(raw.modelUsage) : [];
  return {
    text: raw.result,
    usage: {
      model: models[0] ?? 'unknown',
      inputTokens: num(usage.input_tokens),
      outputTokens: num(usage.output_tokens),
      cacheTokens: num(usage.cache_creation_input_tokens) + num(usage.cache_read_input_tokens),
      ...('total_cost_usd' in raw && typeof raw.total_cost_usd === 'number' ? { reportedUsd: raw.total_cost_usd } : {}),
    },
  };
}

/**
 * Reads `claude -p --output-format stream-json --verbose`: one JSON object per line, the last of type `result`
 * with the same fields as the single-object json format. Lines before it are progress only.
 */
export function parseClaudeStream(stdout: string): ParsedAgentOutput {
  const last = stdout.trim().split('\n').reverse().find((line) => line.includes('"type":"result"'));
  return last === undefined ? { text: stdout } : parseClaudeJson(last);
}

/**
 * Reads `codex exec --json` (JSON lines). The last `turn.completed` holds the thread's token total; a fresh exec is one
 * thread, so that total is this run. `cached_input_tokens` and `cache_write_input_tokens` are parts of `input_tokens`,
 * and `reasoning_output_tokens` is part of `output_tokens`, so neither is added on top. Codex reports no cost.
 */
export function parseCodexJsonl(stdout: string, model: string): ParsedAgentOutput {
  let text = '';
  let usage: UsageCounts | undefined;
  for (const line of stdout.split('\n')) {
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    const item = event.item;
    if (event.type === 'item.completed' && isRecord(item) && item.type === 'agent_message' && typeof item.text === 'string') text = item.text;
    if (event.type === 'turn.completed' && isRecord(event.usage)) {
      const cached = num(event.usage.cached_input_tokens) + num(event.usage.cache_write_input_tokens);
      usage = { model, inputTokens: Math.max(0, num(event.usage.input_tokens) - cached), outputTokens: num(event.usage.output_tokens), cacheTokens: cached };
    }
  }
  return usage === undefined ? { text: text || stdout } : { text: text || stdout, usage };
}

/**
 * Reads the report `hermes -z ... --usage-file <path>` writes. Its `input_tokens` includes the cache reads and writes,
 * so they are taken out to match the other runners. The cost is Hermes's own estimate at list prices.
 */
export function parseHermesUsage(json: string): (UsageCounts & { provider?: string }) | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || typeof raw.input_tokens !== 'number') return undefined;
  const cached = num(raw.cache_read_tokens) + num(raw.cache_write_tokens);
  const total = isRecord(raw.total_including_auxiliary) ? raw.total_including_auxiliary.estimated_cost_usd : raw.estimated_cost_usd;
  return {
    model: typeof raw.model === 'string' ? raw.model : 'unknown',
    ...(typeof raw.provider === 'string' ? { provider: raw.provider } : {}),
    inputTokens: Math.max(0, num(raw.input_tokens) - cached),
    outputTokens: num(raw.output_tokens),
    cacheTokens: cached,
    ...(typeof total === 'number' ? { reportedUsd: total } : {}),
  };
}
