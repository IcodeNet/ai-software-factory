/**
 * Typed question/answer port. Callers ask small structured questions and get numbers back,
 * so a cheap classifier (or plain rules) can sit in front of expensive models.
 * Adapters throw DecisionUnavailableError for any transport, auth or shape problem, so chains can fall through.
 */
export type DecisionQuestion =
  | { type: 'yesNo'; instructions: string; whenTrue?: string; whenFalse?: string }
  | { type: 'choice'; instructions: string; options: Record<string, string> }
  | { type: 'score'; instructions: string; levels: string[] };

export interface DecisionAnswer {
  /** yesNo: probability the statement is true, 0..1. */
  probability?: number;
  /** choice: the selected option key. */
  choice?: string;
  /** choice and score: probability per option or level. */
  probabilities?: Record<string, number>;
  /** score: probability-weighted level index, 0..levels-1. */
  score?: number;
}

/** `task` names the well-known decision so rule-based adapters can answer without reading instructions. */
export interface DecisionRequest {
  task: string;
  state: Record<string, string>;
  questions: Record<string, DecisionQuestion>;
}

export interface DecisionResult {
  provider: string;
  answers: Record<string, DecisionAnswer>;
  usage?: { inputTokens: number; outputTokens: number };
}

export interface DecisionPort {
  readonly id: string;
  decide(request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResult>;
}

export class DecisionUnavailableError extends Error {
  constructor(
    readonly provider: string,
    reason: string,
  ) {
    super(`decision provider ${provider} unavailable: ${reason}`);
    this.name = 'DecisionUnavailableError';
  }
}

export function probabilityOf(result: DecisionResult, key: string): number {
  const value = result.answers[key]?.probability;
  const valid = value !== undefined && value >= 0 && value <= 1;
  if (!valid) throw new DecisionUnavailableError(result.provider, `missing probability for ${key}`);
  return value;
}

export function choiceOf<T extends string>(result: DecisionResult, key: string, allowed: readonly T[]): T {
  const choice = result.answers[key]?.choice;
  const match = allowed.find((option) => option === choice);
  if (match === undefined) throw new DecisionUnavailableError(result.provider, `unexpected choice for ${key}`);
  return match;
}

/** Top-option probability for a choice; 1 when the adapter reports none (rule-based adapters are certain by design). */
export function choiceConfidence(result: DecisionResult, key: string): number {
  const answer = result.answers[key];
  const chosen = answer?.choice;
  if (!answer?.probabilities || chosen === undefined) return 1;
  return answer.probabilities[chosen] ?? 0;
}

export function decisionChain(links: DecisionPort[], onFallback?: (from: string, reason: string) => void): DecisionPort {
  return {
    id: links.map((link) => link.id).join('>'),
    async decide(request, signal) {
      let lastReason = 'empty chain';
      for (const link of links) {
        try {
          return await link.decide(request, signal);
        } catch (error) {
          if (!(error instanceof DecisionUnavailableError)) throw error;
          lastReason = error.message;
          onFallback?.(link.id, error.message);
        }
      }
      throw new DecisionUnavailableError('chain', lastReason);
    },
  };
}
