import { z } from 'zod';
import { describeCallFailure, postJson, type FetchLike } from '../../lib/http';
import { DecisionUnavailableError, type DecisionQuestion, type DecisionRequest, type DecisionResult } from '../../ports/decision';

/**
 * Shared client for the "system one" decision protocol: POST {model, state, questions} and read typed answers.
 * Question types on the wire: noul (yes/no probability), choice (one option + per-option probabilities),
 * score (ordered levels, probability-weighted level index). Answer fields follow the published examples:
 * answers.<name>.{type, noul | choice, probabilities | score, probabilities}.
 */
export interface SystemOneSettings {
  providerId: string;
  url: string;
  model: string;
  headers: Record<string, string>;
  timeoutMs: number;
  fetchImpl?: FetchLike;
}

type WireQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true: string; false: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] };

export function toWireQuestion(question: DecisionQuestion): WireQuestion {
  if (question.type === 'yesNo') {
    const hasCriteria = question.whenTrue !== undefined && question.whenFalse !== undefined;
    return hasCriteria
      ? { type: 'noul', instructions: question.instructions, criteria: { true: question.whenTrue ?? '', false: question.whenFalse ?? '' } }
      : { type: 'noul', instructions: question.instructions };
  }
  if (question.type === 'choice') return { type: 'choice', instructions: question.instructions, criteria: question.options };
  return { type: 'score', instructions: question.instructions, criteria: question.levels };
}

const probabilities = z.record(z.string(), z.number().min(0).max(1));

const wireAnswer = z.union([
  z.looseObject({ type: z.literal('noul'), noul: z.number().min(0).max(1) }),
  z.looseObject({ type: z.literal('choice'), choice: z.string(), probabilities: probabilities.optional() }),
  z.looseObject({ type: z.literal('score'), score: z.number().min(0), probabilities: probabilities.optional() }),
]);

/** Published responses use input_tokens and output_tokens (plus a cost field we ignore); the prompt/completion spelling is kept for other hosts. */
const wireUsage = z
  .looseObject({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    prompt_tokens: z.number().optional(),
    completion_tokens: z.number().optional(),
  })
  .optional();

const wireResponse = z.looseObject({ answers: z.record(z.string(), wireAnswer), usage: wireUsage });

export async function callSystemOne(settings: SystemOneSettings, request: DecisionRequest, signal?: AbortSignal): Promise<DecisionResult> {
  const questions = Object.fromEntries(Object.entries(request.questions).map(([name, question]) => [name, toWireQuestion(question)]));
  let raw: unknown;
  try {
    raw = await postJson({
      url: settings.url,
      body: { model: settings.model, state: request.state, questions },
      headers: settings.headers,
      timeoutMs: settings.timeoutMs,
      fetchImpl: settings.fetchImpl,
      signal,
    });
  } catch (error) {
    const reason = describeCallFailure(error);
    throw new DecisionUnavailableError(settings.providerId, reason);
  }
  const parsed = wireResponse.safeParse(raw);
  if (!parsed.success) throw new DecisionUnavailableError(settings.providerId, 'response did not match the answers shape');
  const answerChecks = Object.entries(request.questions).map(([name, question]) => ({ name, question, answer: parsed.data.answers[name] }));
  for (const { name, question, answer } of answerChecks) {
    if (answer === undefined) throw new DecisionUnavailableError(settings.providerId, `no answer for question ${name}`);
    if (question.type === 'choice' && answer.type === 'choice' && !(answer.choice in question.options)) {
      throw new DecisionUnavailableError(settings.providerId, `answer for ${name} is not one of the offered options`);
    }
  }
  const answers = Object.fromEntries(
    Object.entries(parsed.data.answers).map(([name, answer]) => {
      if (answer.type === 'noul') return [name, { probability: answer.noul }];
      if (answer.type === 'choice') return [name, { choice: answer.choice, probabilities: answer.probabilities }];
      return [name, { score: answer.score, probabilities: answer.probabilities }];
    }),
  );
  const usage = parsed.data.usage;
  const inputTokens = usage?.input_tokens ?? usage?.prompt_tokens;
  const outputTokens = usage?.output_tokens ?? usage?.completion_tokens;
  const hasUsage = inputTokens !== undefined && outputTokens !== undefined;
  return { provider: settings.providerId, answers, ...(hasUsage ? { usage: { inputTokens, outputTokens } } : {}) };
}
