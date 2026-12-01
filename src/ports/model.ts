/** Text-completion port. `low` is cheap/bulk work, `high` is complex work; adapters never see tier semantics. */
export type ModelTier = 'low' | 'high';

export interface CompletionOptions {
  tier: ModelTier;
  system?: string;
  maxTokens?: number;
  temperature?: number;
  json?: boolean;
  signal?: AbortSignal;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
}

export interface Completion {
  text: string;
  provider: string;
  model: string;
  usage?: Usage;
}

/** One configured endpoint+model. A decorator (breaker, cost meter) wraps this same shape. */
export interface ModelPort {
  readonly id: string;
  complete(prompt: string, options: CompletionOptions): Promise<Completion>;
}

export class ModelUnavailableError extends Error {
  constructor(
    readonly provider: string,
    reason: string,
  ) {
    super(`model provider ${provider} unavailable: ${reason}`);
    this.name = 'ModelUnavailableError';
  }
}

export function modelChain(links: ModelPort[], onFallback?: (from: string, reason: string) => void): ModelPort {
  return {
    id: links.map((link) => link.id).join('>'),
    async complete(prompt, options) {
      let lastReason = 'empty chain';
      for (const link of links) {
        try {
          return await link.complete(prompt, options);
        } catch (error) {
          if (!(error instanceof ModelUnavailableError)) throw error;
          lastReason = error.message;
          onFallback?.(link.id, error.message);
        }
      }
      throw new ModelUnavailableError('chain', lastReason);
    },
  };
}

/** Routes by tier so callers hold one object. */
export interface TieredModels {
  complete(prompt: string, options: CompletionOptions): Promise<Completion>;
}

export function tiered(byTier: Record<ModelTier, ModelPort>): TieredModels {
  return { complete: (prompt, options) => byTier[options.tier].complete(prompt, options) };
}
